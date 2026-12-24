/**
 * Symbolic delegation proof for a governed seal.
 *
 * The foundation counts quorum. This module checks the counted approvers, the transfer DS actor,
 * deny-lift recovery, and the 255 assignment bound against the locked projection. Session facts
 * stay on the closed registry witness. A flat in-memory facade harness records a witness-only
 * proof; the SQL seal path records the checked proof.
 */
import type { RoleAssignment, RolebookPolicy } from "@rolebook/core";
import { identityEnd, preciseEnd } from "./delegation.js";
import { effectiveRules } from "./delegation.js";
import { validEpochMs } from "./epoch.js";
import {
	governanceFoundationRecoveryQualified,
	type GovernanceFoundationSealDecision,
} from "./governance-foundation-state.js";
import type {
	GovernanceFoundationRef,
	GovernanceFoundationRequest,
} from "./governance-foundation-types.js";
import { GOVERNANCE_SESSION_INDEPENDENT_WITNESS } from "./governance-session-facts.js";
import type { GroupLineageResolution } from "./group-graph-resolver.js";
import {
	delegableScopeProof,
	isInheritingScope,
	MAX_PROOF_ASSIGNMENTS,
	type ActorAuthorityEvidence,
	type ProofResult,
} from "./hierarchy-inheritance.js";
import { hierarchyTypeGraph } from "./hierarchy-structure.js";
import { CUSTOM_ROLE_LABEL } from "./policy-store.js";

/**
 * The policy role of a live membership whose custom role the tenant removed, or whose rules no
 * longer compile (for example, they exceed a narrowed template). No policy can define this name,
 * so every rule lookup on it is unavailable: the row is kept and counted, never read as harmless.
 */
export const GOVERNANCE_UNRESOLVED_POLICY_ROLE = "\u0000unresolved";

/** Whether `label` is a custom role with no policy role in `memberRoles`. */
export function governanceUnresolvedRole(
	memberRoles: Readonly<Record<string, string>>,
	label: string,
): boolean {
	return !Object.hasOwn(memberRoles, label) && CUSTOM_ROLE_LABEL.test(label);
}

export interface GovernanceProjectionMembership {
	readonly scope: { readonly type: string; readonly id: string };
	readonly subject: GovernanceFoundationRef;
	/** The mapped policy role, or `GOVERNANCE_UNRESOLVED_POLICY_ROLE`. */
	readonly policyRole: string;
	/** Exact finite expiry relied on when this membership was admitted, if any. */
	readonly expiresAt: number | null;
	readonly expiryRemainderMicros?: number;
}

export interface GovernanceLockedResource {
	readonly parents: readonly GovernanceFoundationRef[];
	readonly attributes: Readonly<Record<string, unknown>>;
	readonly hierarchyRevision: string;
}

/** One live ownership row. Scope type and id stay distinct across resource types. */
export interface GovernanceProjectionOwner {
	readonly scope: { readonly type: string; readonly id: string };
	readonly subject: GovernanceFoundationRef;
	/** Present when the source profile named the ownership role. The primary type may omit it. */
	readonly ownershipRole?: string;
}

export interface GovernanceProjection {
	readonly identityEnds?: ReadonlyMap<RoleAssignment, number>;
	readonly memberships: readonly GovernanceProjectionMembership[];
	readonly identityAssignments: readonly RoleAssignment[];
	readonly owners: readonly GovernanceProjectionOwner[];
	readonly resourceType: string;
	readonly lockedResource?: GovernanceLockedResource;
}

export interface GovernanceProjectionRow {
	readonly resourceId: string;
	readonly subjectType: string;
	readonly subjectId: string;
	readonly role: string;
	readonly expiresAt: number | null;
	readonly expiryRemainderMicros?: number;
}

export interface GovernanceIdentityRow {
	readonly expiresAt?: number;
	readonly subjectType: string;
	readonly subjectId: string;
	readonly role: string;
	readonly scopeType: string;
	readonly scopeId: string;
	readonly appliesTo: string;
}

/** Owner or member subject row before role-map and resource-type assignment. */
export interface GovernanceProjectionSubjectRow {
	readonly resourceId: string;
	readonly subjectType: string;
	readonly subjectId: string;
}

/**
 * One governed resource type's locked rows. Role maps and ownership roles apply only to this
 * type. The SQL owner supplies one profile per registered type besides the command's primary.
 */
export interface GovernanceProjectionSourceRows {
	readonly resourceType: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	readonly memberships: readonly GovernanceProjectionRow[];
	readonly owners: readonly GovernanceProjectionSubjectRow[];
}

export function governanceActorKey(ref: { readonly type: string; readonly id: string }): string {
	return `${ref.type}\u0000${ref.id}`;
}

function sameRef(
	left: { readonly type: string; readonly id: string },
	right: { readonly type: string; readonly id: string },
): boolean {
	return left.type === right.type && left.id === right.id;
}

function mapped(roles: Readonly<Record<string, string>>, name: string): string | undefined {
	return Object.hasOwn(roles, name) ? roles[name] : undefined;
}

function appendMemberships(
	target: GovernanceProjectionMembership[],
	resourceType: string,
	memberRoles: Readonly<Record<string, string>>,
	rows: readonly GovernanceProjectionRow[],
	now: number,
): "ok" | "unavailable" {
	if (resourceType.length === 0) return "unavailable";
	for (const row of rows) {
		if (row.expiresAt !== null) {
			if (!validEpochMs(row.expiresAt)) return "unavailable";
			const end = preciseEnd(row.expiresAt, row.expiryRemainderMicros);
			if (!Number.isFinite(end)) return "unavailable";
			if (end <= now) continue;
		}
		// A custom role that no longer resolves is kept as unknown: only a decision that depends on
		// this row is unavailable. Any other unmapped label is a configuration fault.
		const policyRole = governanceUnresolvedRole(memberRoles, row.role)
			? GOVERNANCE_UNRESOLVED_POLICY_ROLE
			: mapped(memberRoles, row.role);
		if (
			!policyRole ||
			row.resourceId.length === 0 ||
			row.subjectType.length === 0 ||
			row.subjectId.length === 0
		)
			return "unavailable";
		target.push({
			scope: { type: resourceType, id: row.resourceId },
			subject: { type: row.subjectType, id: row.subjectId },
			policyRole,
			expiresAt: row.expiresAt,
			...(row.expiryRemainderMicros && { expiryRemainderMicros: row.expiryRemainderMicros }),
		});
	}
	return "ok";
}

function appendOwners(
	target: GovernanceProjectionOwner[],
	resourceType: string,
	ownershipRole: string | undefined,
	rows: readonly GovernanceProjectionSubjectRow[],
): "ok" | "unavailable" {
	if (resourceType.length === 0) return "unavailable";
	if (ownershipRole !== undefined && ownershipRole.length === 0) return "unavailable";
	for (const row of rows) {
		if (row.resourceId.length === 0 || row.subjectType.length === 0 || row.subjectId.length === 0)
			return "unavailable";
		target.push({
			scope: { type: resourceType, id: row.resourceId },
			subject: { type: row.subjectType, id: row.subjectId },
			...(ownershipRole !== undefined ? { ownershipRole } : {}),
		});
	}
	return "ok";
}

export function governanceProjectionFromRows(input: {
	readonly now: number;
	readonly resourceType: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly memberships: readonly GovernanceProjectionRow[];
	readonly identity: readonly GovernanceIdentityRow[];
	readonly owners: readonly GovernanceProjectionSubjectRow[];
	/** Ownership role for the primary type. Extra types carry their own on `sources`. */
	readonly ownershipRole?: string;
	/** Other resource types. Each keeps its own scope type, role map and ownership role. */
	readonly sources?: readonly GovernanceProjectionSourceRows[];
	readonly lockedResource?: GovernanceLockedResource;
}): GovernanceProjection | "unavailable" {
	if (!Number.isFinite(input.now)) return "unavailable";
	const memberships: GovernanceProjectionMembership[] = [];
	const owners: GovernanceProjectionOwner[] = [];
	if (
		appendMemberships(
			memberships,
			input.resourceType,
			input.memberRoles,
			input.memberships,
			input.now,
		) === "unavailable"
	)
		return "unavailable";
	if (appendOwners(owners, input.resourceType, input.ownershipRole, input.owners) === "unavailable")
		return "unavailable";
	const seenTypes = new Set<string>([input.resourceType]);
	for (const source of input.sources ?? []) {
		if (source.resourceType.length === 0 || source.ownershipRole.length === 0) return "unavailable";
		if (seenTypes.has(source.resourceType)) return "unavailable";
		seenTypes.add(source.resourceType);
		if (
			appendMemberships(
				memberships,
				source.resourceType,
				source.memberRoles,
				source.memberships,
				input.now,
			) === "unavailable"
		)
			return "unavailable";
		if (
			appendOwners(owners, source.resourceType, source.ownershipRole, source.owners) ===
			"unavailable"
		)
			return "unavailable";
	}
	const identityAssignments: RoleAssignment[] = [];
	const identityEnds = new Map<RoleAssignment, number>();
	for (const row of input.identity) {
		if (row.appliesTo !== "self" && row.appliesTo !== "descendants") return "unavailable";
		if (
			row.role.length === 0 ||
			row.scopeType.length === 0 ||
			row.scopeId.length === 0 ||
			row.subjectType.length === 0 ||
			row.subjectId.length === 0
		)
			return "unavailable";
		const assignment: RoleAssignment = {
			subject: { type: row.subjectType, id: row.subjectId },
			role: row.role,
			scope: {
				resource: { type: row.scopeType, id: row.scopeId },
				appliesTo: row.appliesTo,
			},
		};
		if (row.expiresAt !== undefined) {
			if (!validEpochMs(row.expiresAt) || row.expiresAt <= input.now) return "unavailable";
			identityEnds.set(assignment, row.expiresAt);
		}
		identityAssignments.push(assignment);
	}
	if (input.lockedResource !== undefined) {
		if (input.lockedResource.hierarchyRevision.length === 0) return "unavailable";
		for (const parent of input.lockedResource.parents) {
			if (parent.type.length === 0 || parent.id.length === 0) return "unavailable";
		}
	}
	return {
		memberships,
		identityAssignments,
		...(identityEnds.size > 0 && { identityEnds }),
		owners,
		resourceType: input.resourceType,
		...(input.lockedResource !== undefined ? { lockedResource: input.lockedResource } : {}),
	};
}

/** Approver first, then the resolver groups. Overflow is unavailable, never a truncated allow. */
export function governancePrincipalsFromLineage(
	subject: { readonly type: string; readonly id: string },
	resolution: GroupLineageResolution,
): readonly GovernanceFoundationRef[] | "unavailable" {
	if (!resolution.ok) return "unavailable";
	if (subject.type.length === 0 || subject.id.length === 0) return "unavailable";
	const list: GovernanceFoundationRef[] = [{ type: subject.type, id: subject.id }];
	for (const group of resolution.groups) {
		if (sameRef(group, subject) || list.some((item) => sameRef(item, group))) continue;
		list.push({ type: group.type, id: group.id });
		if (list.length > 65) return "unavailable";
	}
	return list;
}

function denies(policy: RolebookPolicy, roleName: string): boolean | "unavailable" {
	const rules = effectiveRules(policy, roleName);
	if (!rules) return "unavailable";
	return rules.some((rule) => rule.effect === "deny");
}

function worse(left: ProofResult, right: ProofResult): ProofResult {
	if (left === "unavailable" || right === "unavailable") return "unavailable";
	if (left === "forbidden" || right === "forbidden") return "forbidden";
	return "ok";
}

function onScope(
	row: GovernanceProjectionMembership,
	scope: { readonly type: string; readonly id: string },
): boolean {
	return sameRef(row.scope, scope);
}

function withoutSubject(
	rows: readonly GovernanceProjectionMembership[],
	subject: GovernanceFoundationRef,
	scope: { readonly type: string; readonly id: string },
): GovernanceProjectionMembership[] {
	return rows.filter((row) => !(onScope(row, scope) && sameRef(row.subject, subject)));
}

function replaceSubject(
	rows: readonly GovernanceProjectionMembership[],
	subject: GovernanceFoundationRef,
	scope: { readonly type: string; readonly id: string },
	policyRole: string,
): GovernanceProjectionMembership[] {
	let found = false;
	const next = rows.map((row) => {
		if (onScope(row, scope) && sameRef(row.subject, subject)) {
			found = true;
			return { scope: row.scope, subject: row.subject, policyRole, expiresAt: row.expiresAt };
		}
		return row;
	});
	if (!found)
		next.push({ scope: { type: scope.type, id: scope.id }, subject, policyRole, expiresAt: null });
	return next;
}

function postOwnerRows(
	owners: readonly GovernanceProjectionOwner[],
	payload: GovernanceFoundationRequest["payload"],
): readonly GovernanceProjectionOwner[] | "unavailable" {
	if (payload.command !== "transferOwnership") return owners;
	const next = owners.slice();
	const index = next.findIndex(
		(owner) =>
			owner.scope.type === payload.resource.type &&
			owner.scope.id === payload.resource.id &&
			sameRef(owner.subject, payload.prior.owner),
	);
	if (index < 0) return "unavailable";
	const prior = next[index];
	if (!prior) return "unavailable";
	next[index] = {
		scope: prior.scope,
		subject: { type: payload.target.type, id: payload.target.id },
		...(prior.ownershipRole !== undefined ? { ownershipRole: prior.ownershipRole } : {}),
	};
	return next;
}

function ownershipRoleOf(
	owners: readonly GovernanceProjectionOwner[],
	primaryType: string,
	primaryRole: string,
): (type: string) => string | undefined {
	return (type) => {
		let role: string | undefined;
		for (const owner of owners) {
			if (owner.scope.type !== type || owner.ownershipRole === undefined) continue;
			if (role === undefined) role = owner.ownershipRole;
			else if (role !== owner.ownershipRole) return undefined;
		}
		if (role !== undefined) return role;
		if (type === primaryType) return primaryRole;
		return undefined;
	};
}

/** Complete closure proved over the 255/256 assignment limit. Not an unreadable proof. */
export interface GovernanceAssignmentBoundNoncompliance {
	readonly kind: "noncompliance";
	readonly code: "NOT_GRANTED";
}

const ASSIGNMENT_BOUND_NONCOMPLIANCE: GovernanceAssignmentBoundNoncompliance = Object.freeze({
	kind: "noncompliance",
	code: "NOT_GRANTED",
});

interface CheckedProof {
	readonly kind: "checked";
	readonly witness: typeof GOVERNANCE_SESSION_INDEPENDENT_WITNESS;
	readonly owner: GovernanceFoundationRef;
	readonly removedDenyOnF: boolean;
	readonly removedDenyElsewhere: boolean;
	/**
	 * The command removes or replaces a custom role that no longer resolves. Whether that lifts a
	 * deny is unknown, so only the current owner's own request or counted approval completes it, as
	 * on the direct path.
	 */
	readonly removedUnresolvedOnF: boolean;
	readonly transferRemovesDeny: boolean;
	/**
	 * Who can stand for the owner when a deny on F, or an unresolved role on F, is lifted.
	 * `possible`: the owner may still count as an approver. `requested`: the deny binds the owner (as
	 * its target or through the denied group) and the owner asked to lift it; the owner can never
	 * count as a beneficiary, so its own request is its part (delegation ceiling rule 3: the owner can
	 * always recover). An unresolved role the owner asked to remove is `requested` whether or not it
	 * binds the owner. `excluded`: the owner asked for a deny that does not bind it, or is bound and
	 * someone else asked.
	 */
	readonly ownerRecovery: "possible" | "requested" | "excluded" | "not_granted" | "unavailable";
	/**
	 * Who may carry a grant or change that puts a deny-carrying role on a group (delegation ceiling
	 * rule 2: such a deny reaches every member, so it belongs to the current owner).
	 * `owner_requested`: the current owner asked for it. `owner_approval`: it needs the current
	 * owner as a counted approver. `excluded`: someone else asked and the owner is in that group,
	 * so the owner is a beneficiary and can never count. `none`: no such deny.
	 */
	readonly groupDeny: "none" | "owner_requested" | "owner_approval" | "excluded" | "unavailable";
	readonly actors: ReadonlyMap<string, ProofResult>;
	readonly transferActor: string | undefined;
	/** Set when an affected principal's complete post-closure exceeds the assignment bound. */
	readonly assignmentBound?: GovernanceAssignmentBoundNoncompliance;
}

interface FlatProof {
	readonly kind: "flat";
	readonly witness: typeof GOVERNANCE_SESSION_INDEPENDENT_WITNESS;
}

const PROOFS = new WeakMap<object, CheckedProof | FlatProof>();

export function governanceDsActorResult(
	request: object,
	approver: { readonly type: string; readonly id: string },
): ProofResult | "absent" {
	const proof = PROOFS.get(request);
	if (!proof || proof.kind !== "checked") return "absent";
	return proof.actors.get(governanceActorKey(approver)) ?? "absent";
}

/** DS-ok approvers only. Unresolved results block only when those approvers are still short of `required`. */
export function governanceDsQuorum(input: {
	readonly required: number;
	readonly countedApprovers: readonly { readonly type: string; readonly id: string }[];
	readonly actor: (approver: {
		readonly type: string;
		readonly id: string;
	}) => ProofResult | "absent";
}): "ok" | "pending" | "unavailable" {
	let passed = 0;
	let unresolved = false;
	for (const approver of input.countedApprovers) {
		const result = input.actor(approver);
		if (result === "ok") {
			passed += 1;
			continue;
		}
		if (result === "forbidden") continue;
		unresolved = true;
	}
	if (passed >= input.required) return "ok";
	return unresolved ? "unavailable" : "pending";
}

/**
 * Membership and identity rows for one closure must stay <= 255. One direct-owner assignment
 * is reserved for the Core binding. Rows outside the closure are not counted.
 * A counted excess is noncompliance. Unreadable or missing closures stay unavailable at the caller.
 */
export function governanceClosurePostBound(input: {
	readonly closure: readonly { readonly type: string; readonly id: string }[];
	readonly memberships: readonly GovernanceProjectionMembership[];
	readonly identityAssignments: readonly RoleAssignment[];
	readonly owners: readonly GovernanceProjectionOwner[];
}): "ok" | GovernanceAssignmentBoundNoncompliance {
	let membershipCount = 0;
	for (const row of input.memberships) {
		if (input.closure.some((principal) => sameRef(principal, row.subject))) membershipCount += 1;
	}
	let identityCount = 0;
	for (const assignment of input.identityAssignments) {
		if (input.closure.some((principal) => sameRef(principal, assignment.subject)))
			identityCount += 1;
	}
	const membershipIdentity = membershipCount + identityCount;
	if (membershipIdentity > MAX_PROOF_ASSIGNMENTS) return ASSIGNMENT_BOUND_NONCOMPLIANCE;
	return "ok";
}

/** In-memory public-status harness. It carries the session witness and no inheriting projection. */
export function governanceBindFlatSessionProof(request: object): void {
	PROOFS.set(
		request,
		Object.freeze({ kind: "flat", witness: GOVERNANCE_SESSION_INDEPENDENT_WITNESS }),
	);
}

export interface GovernanceInheritanceRecord {
	readonly recoveryEligibility?: "eligible" | "ineligible" | "unavailable";
	readonly recoveryStanding?: (
		principals: readonly GovernanceFoundationRef[],
	) => ProofResult | "not_granted";
	readonly identityExpiries?: ReadonlyMap<string, readonly string[]>;
	readonly policy: RolebookPolicy;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly chain: readonly { readonly type: string; readonly id: string }[];
	readonly projection: GovernanceProjection;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	readonly owner: GovernanceFoundationRef;
	readonly targetKind: "user" | "group";
	readonly closures: ReadonlyMap<string, readonly GovernanceFoundationRef[] | "unavailable">;
}

function actorRows(
	rows: readonly GovernanceProjectionMembership[],
	closure: readonly GovernanceFoundationRef[],
	owners: readonly GovernanceProjectionOwner[],
	identityAssignments: readonly RoleAssignment[],
): ActorAuthorityEvidence {
	const identity = identityAssignments.filter((assignment) =>
		closure.some((principal) => sameRef(principal, assignment.subject)),
	);
	const memberships = rows
		.filter((row) => closure.some((principal) => sameRef(principal, row.subject)))
		.map((row) => ({
			scope: row.scope,
			subject: row.subject,
			policyRole: row.policyRole,
			...(row.expiresAt !== null && {
				expiresAt: preciseEnd(row.expiresAt, row.expiryRemainderMicros),
			}),
		}));
	const ownedTypes: string[] = [];
	for (const owner of owners) {
		if (!closure.some((principal) => sameRef(principal, owner.subject))) continue;
		if (!ownedTypes.includes(owner.scope.type)) ownedTypes.push(owner.scope.type);
	}
	return {
		principals: closure,
		identityAssignments: identity,
		memberships,
		ownedTypes,
		complete: true,
	};
}

export function governanceRecordInheritanceProof(
	request: GovernanceFoundationRequest,
	input: GovernanceInheritanceRecord,
): "ok" | "unavailable" {
	const scope = input.chain[0];
	if (!scope) return "unavailable";
	const payload = request.payload;
	const graph = hierarchyTypeGraph(input.policy.resources);
	let post = input.projection.memberships.map((row) => ({
		scope: row.scope,
		subject: row.subject,
		policyRole: row.policyRole,
		expiresAt: row.expiresAt,
	}));
	const added: string[] = [];
	let attachesGroupDeny = false;
	if (payload.command === "grantRole" || payload.command === "changeRole") {
		const role = mapped(input.memberRoles, payload.role);
		if (!role) return "unavailable";
		added.push(role);
		post = replaceSubject(post, payload.target, scope, role);
		if (input.targetKind === "group") {
			const deny = denies(input.policy, role);
			if (deny === "unavailable") return "unavailable";
			attachesGroupDeny = deny;
		}
	} else if (payload.command === "revokeMember") {
		post = withoutSubject(post, payload.target, scope);
	} else {
		post = withoutSubject(post, payload.target, scope);
		added.push(input.ownershipRole);
		if (payload.formerOwner.mode === "role") {
			const role = mapped(input.memberRoles, payload.formerOwner.role);
			if (!role) return "unavailable";
			added.push(role);
			post = replaceSubject(post, payload.prior.owner, scope, role);
		}
	}
	let removedDenyOnF = false;
	let removedDenyElsewhere = false;
	// Read from the command too: an expired row is not in the projection.
	const priorUnresolved =
		(payload.command === "changeRole" || payload.command === "revokeMember") &&
		governanceUnresolvedRole(input.memberRoles, payload.prior.role);
	let removedUnresolvedOnF = priorUnresolved;
	// The first post-state row per (scope, subject), as a linear search would find it: one pass,
	// so the comparison below stays linear in the projection size.
	const postKey = (row: GovernanceProjectionMembership) =>
		JSON.stringify([row.scope.type, row.scope.id, row.subject.type, row.subject.id]);
	const postByKey = new Map<string, GovernanceProjectionMembership>();
	for (const item of post) {
		const key = postKey(item);
		if (!postByKey.has(key)) postByKey.set(key, item);
	}
	for (const row of input.projection.memberships) {
		const next = postByKey.get(postKey(row));
		if (next && next.policyRole === row.policyRole) continue;
		if (row.policyRole === GOVERNANCE_UNRESOLVED_POLICY_ROLE && onScope(row, scope)) {
			// An ownership transfer has no owner recovery: the unknown deny cannot be ruled out.
			if (payload.command === "transferOwnership") return "unavailable";
			removedUnresolvedOnF = true;
			continue;
		}
		const deny = denies(input.policy, row.policyRole);
		if (deny === "unavailable") return "unavailable";
		if (deny !== true) continue;
		if (onScope(row, scope)) removedDenyOnF = true;
		else removedDenyElsewhere = true;
	}
	// Bringing a deny-carrying membership's end forward lifts its denies when it lapses, even
	// though the role name stays the same.
	if (
		payload.command === "changeRole" &&
		!priorUnresolved &&
		payload.expiresAt !== null &&
		(payload.prior.expiresAt === null || payload.expiresAt < payload.prior.expiresAt)
	) {
		const prior = mapped(input.memberRoles, payload.prior.role);
		if (!prior) return "unavailable";
		const deny = denies(input.policy, prior);
		if (deny === "unavailable") return "unavailable";
		if (deny) removedDenyOnF = true;
	}
	let transferRemovesDeny = false;
	if (payload.command === "transferOwnership") {
		const ownershipDeny = denies(input.policy, input.ownershipRole);
		if (ownershipDeny === "unavailable") return "unavailable";
		if (ownershipDeny === true || removedDenyOnF || removedDenyElsewhere)
			transferRemovesDeny = true;
		removedDenyOnF = false;
		removedDenyElsewhere = false;
	}
	const ownerRows = postOwnerRows(input.projection.owners, payload);
	if (ownerRows === "unavailable") return "unavailable";
	const inheriting = isInheritingScope(graph, input.inheritingTypes, scope.type);
	let assignmentBound: GovernanceAssignmentBoundNoncompliance | undefined;
	if (inheriting) {
		const affected: GovernanceFoundationRef[] = [payload.target];
		if (payload.command === "transferOwnership") affected.push(payload.prior.owner);
		const seenAffected = new Set<string>();
		for (const subject of affected) {
			const affectedKey = governanceActorKey(subject);
			if (seenAffected.has(affectedKey)) continue;
			seenAffected.add(affectedKey);
			const affectedClosure = input.closures.get(affectedKey);
			if (affectedClosure === undefined || affectedClosure === "unavailable") return "unavailable";
			const bound = governanceClosurePostBound({
				closure: affectedClosure,
				memberships: post,
				identityAssignments: input.projection.identityAssignments,
				owners: ownerRows,
			});
			// Proven excess refuses the effect later. It does not erase a qualified approver.
			if (bound !== "ok") assignmentBound = bound;
		}
	}
	const actors = new Map<string, ProofResult>();
	const keys: string[] = [];
	if (payload.command === "transferOwnership") keys.push(governanceActorKey(payload.prior.owner));
	else for (const decision of request.decisions) keys.push(governanceActorKey(decision.approver));
	for (const key of keys) {
		if (actors.has(key)) continue;
		const closure = input.closures.get(key);
		if (closure === undefined || closure === "unavailable") {
			actors.set(key, "unavailable");
			continue;
		}
		if (inheriting) {
			const bound = governanceClosurePostBound({
				closure,
				memberships: post,
				identityAssignments: input.projection.identityAssignments,
				owners: ownerRows,
			});
			if (bound !== "ok") {
				// Resolved excess: this approver does not count and is not retryable.
				// Another approver inside the bound still qualifies.
				actors.set(key, "forbidden");
				continue;
			}
		}
		let result: ProofResult = "ok";
		const preEvidence = actorRows(
			input.projection.memberships,
			closure,
			ownerRows,
			input.projection.identityAssignments,
		);
		const postMemberships = actorRows(
			post,
			closure,
			ownerRows,
			input.projection.identityAssignments,
		).memberships;
		for (const roleName of added) {
			result = worse(
				result,
				delegableScopeProof({
					policy: input.policy,
					graph,
					inheritingTypes: input.inheritingTypes,
					roleName,
					chainOfF: input.chain,
					evidence: {
						...preEvidence,
						...(input.projection.identityEnds && { identityEnds: input.projection.identityEnds }),
					},
					...(payload.command === "grantRole" || payload.command === "changeRole"
						? {
								term: {
									end:
										key === governanceActorKey(input.owner)
											? -Infinity
											: (payload.expiresAt ?? Infinity),
									target: payload.target,
									currentEnd:
										payload.command === "changeRole"
											? (payload.prior.expiresAt ?? Infinity)
											: -Infinity,
									currentRole:
										payload.command === "changeRole"
											? mapped(input.memberRoles, payload.prior.role)
											: undefined,
									principalEnd: (subject: GovernanceFoundationRef) =>
										closure[0]
											? Math.min(
													identityEnd(input.identityExpiries, closure[0], closure[0]),
													identityEnd(input.identityExpiries, closure[0], subject),
												)
											: Number.NaN,
								},
							}
						: {}),
					ownershipRoleOf: ownershipRoleOf(
						ownerRows,
						input.projection.resourceType,
						input.ownershipRole,
					),
					postMemberships,
				}),
			);
		}
		actors.set(key, result);
	}
	const ownerClosure = input.closures.get(governanceActorKey(input.owner));
	let ownerRecovery: CheckedProof["ownerRecovery"] = "possible";
	if (ownerClosure === undefined || ownerClosure === "unavailable") ownerRecovery = "unavailable";
	else {
		// The deny binds the owner: as its target, or through the denied group.
		const bound =
			sameRef(input.owner, payload.target) ||
			(input.targetKind === "group" &&
				ownerClosure.some((principal) => sameRef(principal, payload.target)));
		const asked = sameRef(input.owner, request.requester);
		if (bound) ownerRecovery = asked ? "requested" : "excluded";
		else if (asked) ownerRecovery = removedUnresolvedOnF ? "requested" : "excluded";
		if (ownerRecovery === "requested" && (removedDenyOnF || removedUnresolvedOnF)) {
			if (input.recoveryEligibility === "ineligible") ownerRecovery = "not_granted";
			else if (input.recoveryEligibility === "unavailable") ownerRecovery = "unavailable";
			else if (removedUnresolvedOnF || input.inheritingTypes.has(scope.type)) {
				const withinBound =
					!input.inheritingTypes.has(scope.type) ||
					governanceClosurePostBound({
						closure: ownerClosure,
						memberships: post,
						identityAssignments: input.projection.identityAssignments,
						owners: ownerRows,
					}) === "ok";
				const standing = withinBound ? input.recoveryStanding?.(ownerClosure) : "not_granted";
				switch (standing) {
					case "ok":
						break;
					case "not_granted":
						ownerRecovery = "not_granted";
						break;
					case "forbidden":
						ownerRecovery = "excluded";
						break;
					default:
						ownerRecovery = "unavailable";
				}
			}
		}
	}
	let groupDeny: CheckedProof["groupDeny"] = "none";
	if (attachesGroupDeny) {
		if (ownerClosure === undefined || ownerClosure === "unavailable") groupDeny = "unavailable";
		else if (sameRef(input.owner, request.requester)) groupDeny = "owner_requested";
		else if (ownerClosure.some((principal) => sameRef(principal, payload.target)))
			groupDeny = "excluded";
		else groupDeny = "owner_approval";
	}
	PROOFS.set(request, {
		kind: "checked",
		witness: GOVERNANCE_SESSION_INDEPENDENT_WITNESS,
		owner: input.owner,
		removedDenyOnF,
		removedDenyElsewhere,
		removedUnresolvedOnF,
		transferRemovesDeny,
		ownerRecovery,
		groupDeny,
		actors,
		transferActor:
			payload.command === "transferOwnership" ? governanceActorKey(payload.prior.owner) : undefined,
		...(assignmentBound !== undefined ? { assignmentBound } : {}),
	});
	return "ok";
}

export function governanceRecoveryOwner(
	request: GovernanceFoundationRequest,
): GovernanceFoundationRef | undefined {
	const proof = PROOFS.get(request);
	return proof?.kind === "checked" &&
		(proof.removedDenyOnF || proof.removedUnresolvedOnF) &&
		proof.ownerRecovery === "requested"
		? proof.owner
		: undefined;
}

export function governanceAdmitInheritance(
	request: GovernanceFoundationRequest,
	decision: GovernanceFoundationSealDecision,
):
	| "ok"
	| "pending"
	| "unavailable"
	| { readonly kind: "forbidden"; readonly code: "NOT_GRANTED" | "EXPLICIT_DENY" }
	| GovernanceAssignmentBoundNoncompliance {
	const proof = PROOFS.get(request);
	if (!proof || proof.witness !== GOVERNANCE_SESSION_INDEPENDENT_WITNESS) return "unavailable";
	if (proof.kind === "flat") return "ok";
	if (decision.kind !== "seal") return "ok";
	if (proof.transferRemovesDeny || proof.removedDenyElsewhere)
		return { kind: "forbidden", code: "EXPLICIT_DENY" };
	// Affected-principal excess refuses the effect. Counted approvers stay qualified.
	if (proof.assignmentBound) return proof.assignmentBound;
	if (proof.transferActor !== undefined) {
		const actor = proof.actors.get(proof.transferActor);
		if (actor === undefined || actor === "unavailable") return "unavailable";
		if (actor === "forbidden") return { kind: "forbidden", code: "NOT_GRANTED" };
		return "ok";
	}
	const quorum = governanceDsQuorum({
		required: decision.required,
		countedApprovers: decision.countedApprovers,
		actor: (approver) => proof.actors.get(governanceActorKey(approver)) ?? "absent",
	});
	if (quorum !== "ok") return quorum;
	const ownerPasses = decision.countedApprovers.some(
		(approver) =>
			sameRef(approver, proof.owner) && proof.actors.get(governanceActorKey(approver)) === "ok",
	);
	// A quorum of managers is not the owner: a deny on a group needs the owner's own request or
	// counted approval, and the owner cannot count for a group it belongs to.
	if (proof.groupDeny === "unavailable") return "unavailable";
	if (proof.groupDeny === "excluded") return { kind: "forbidden", code: "NOT_GRANTED" };
	if (proof.groupDeny === "owner_approval" && !ownerPasses) return "pending";
	if (!proof.removedDenyOnF && !proof.removedUnresolvedOnF) return "ok";
	if (ownerPasses && governanceFoundationRecoveryQualified(request, decision, proof.owner))
		return "ok";
	if (proof.ownerRecovery === "requested") return "ok";
	if (proof.ownerRecovery === "unavailable") return "unavailable";
	if (proof.ownerRecovery === "not_granted") return { kind: "forbidden", code: "NOT_GRANTED" };
	if (proof.ownerRecovery === "excluded") return { kind: "forbidden", code: "EXPLICIT_DENY" };
	return "pending";
}
