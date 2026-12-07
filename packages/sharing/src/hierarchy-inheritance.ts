/**
 * Pure C-side rules of the bounded hierarchy capability (contract IN-1..IN-7, DS-1..DS-9, R6 §4):
 * which scopes inherit, which permissions of a role reach below a scope, the inherited assignment
 * projection handed to Core, the conservative delegable-scope proof, the move proof and the IN-7
 * activation inventory classification.
 *
 * No I/O and no second evaluator: rule-level tests here only ever REFUSE (they decide whether a
 * proof obligation is met); every allow is still a real Core decision made by the caller on the
 * projected binding. Dormant: nothing here is reachable from a public API until the B+C boundary is
 * enabled atomically.
 */
import type { PolicyRule, ResourceRef, RoleAssignment, RolebookPolicy } from "@rolebook/core";
import { DELEGATION_LIMITS } from "./delegated-authority-types.js";
import {
	concretePermissions,
	effectiveRules,
	membershipEnd,
	namesPermission,
	permissionsAboveTemplate,
} from "./delegation.js";
import { validEnd } from "./epoch.js";
import type { HierarchyRef, HierarchyTypeGraph } from "./hierarchy-structure.js";

/** Core's assignment cap; the DS proof reserves one entry for the actor's direct ownership. */
export const MAX_BINDING_ASSIGNMENTS = 256;
export const MAX_PROOF_ASSIGNMENTS = MAX_BINDING_ASSIGNMENTS - 1;

function sameRef(a: ResourceRef, b: ResourceRef): boolean {
	return a.type === b.type && a.id === b.id;
}

/** Whether a resource of type `below` can lie strictly below a resource of type `scope`. */
export function typeCanLieStrictlyBelow(
	graph: HierarchyTypeGraph,
	below: string,
	scope: string,
): boolean {
	if (below === scope) return graph.recursive(scope);
	const seen = new Set<string>();
	for (
		let current = graph.parentOf(below);
		current !== undefined;
		current = graph.parentOf(current)
	) {
		if (current === scope) return true;
		if (seen.has(current)) return false;
		seen.add(current);
	}
	return false;
}

/** Types at or below `type` (the type itself and every type that can lie strictly below it). */
export function typesAtOrBelow(
	graph: HierarchyTypeGraph,
	types: readonly string[],
	type: string,
): readonly string[] {
	return types.filter(
		(candidate) => candidate === type || typeCanLieStrictlyBelow(graph, candidate, type),
	);
}

/**
 * An inheriting scope (contract 6.1): some configured inheriting type can lie strictly below it, so
 * a membership stored there is emitted as `descendants` for at least one type.
 */
export function isInheritingScope(
	graph: HierarchyTypeGraph,
	inheritingTypes: ReadonlySet<string>,
	scopeType: string,
): boolean {
	for (const type of inheritingTypes)
		if (typeCanLieStrictlyBelow(graph, type, scopeType)) return true;
	return false;
}

/**
 * The reaching permissions of `roleName` at a scope of `scopeType`: concrete `T:a` named by an allow
 * among the role's effective rules, where T inherits and can lie strictly below the scope.
 * `undefined` when the role cannot be resolved (callers refuse as unavailable).
 */
export function reachingPermissions(
	policy: RolebookPolicy,
	graph: HierarchyTypeGraph,
	inheritingTypes: ReadonlySet<string>,
	roleName: string,
	scopeType: string,
): readonly string[] | undefined {
	const rules = effectiveRules(policy, roleName);
	if (!rules) return undefined;
	const reaching = new Set<string>();
	for (const rule of rules) {
		if (rule.effect !== "allow") continue;
		const permissions = concretePermissions(policy, rule.permission);
		if (!permissions) return undefined;
		for (const permission of permissions) {
			const type = permission.slice(0, permission.indexOf(":"));
			if (inheritingTypes.has(type) && typeCanLieStrictlyBelow(graph, type, scopeType))
				reaching.add(permission);
		}
	}
	return Object.freeze([...reaching].sort());
}

/** An unrestricted allow naming the permission: no `where`, no `fields`. */
export function isUnrestrictedAllowFor(rule: PolicyRule, permission: string): boolean {
	return (
		rule.effect === "allow" &&
		rule.where === undefined &&
		rule.fields === undefined &&
		namesPermission(rule, permission)
	);
}

/** Whether a role (effective rules) holds any deny naming one of `permissions`, whatever its condition. */
export function roleDeniesAny(
	policy: RolebookPolicy,
	roleName: string,
	permissions: readonly string[],
): boolean | undefined {
	const rules = effectiveRules(policy, roleName);
	if (!rules) return undefined;
	return rules.some(
		(rule) =>
			rule.effect === "deny" && permissions.some((permission) => namesPermission(rule, permission)),
	);
}

function roleHasUnrestrictedAllow(
	policy: RolebookPolicy,
	roleName: string,
	permission: string,
): boolean | undefined {
	const rules = effectiveRules(policy, roleName);
	if (!rules) return undefined;
	return rules.some((rule) => isUnrestrictedAllowFor(rule, permission));
}

/** A stored membership as the projection reads it: its scope, principal, label and expiry. */
export interface ScopedMembership {
	readonly expiryRemainderMicros?: number;
	readonly scope: HierarchyRef;
	readonly subject: ResourceRef;
	/** Stored member-role label (possibly `custom:*`), mapped through the scope type's configuration. */
	readonly role: string;
	readonly expiresAt?: Date;
}

/** Per-type Sharing configuration the projection needs (member-role labels, ownership role). */
export interface InheritanceTypeConfiguration {
	readonly actions?: Readonly<Record<string, string>>;
	readonly management?: Readonly<Record<string, string | undefined>>;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly ownershipRole: string;
	/**
	 * Custom-role labels that exist in the tenant but cannot be used (retired). A row naming one is
	 * valid evidence: it grants nothing, and, when it is the requesting principals' own applicable
	 * row, the projection is `retired_role` (the flat path's closed denial), never `unknown_role`.
	 */
	readonly unavailableRoles?: ReadonlySet<string>;
	/**
	 * The subset of `unavailableRoles` the tenant positively retired. Only these are proven
	 * tombstones the IN-7 inventory may clear; an undecodable live record stays unavailable.
	 */
	readonly retiredRoles?: ReadonlySet<string>;
}

export type InheritedProjection =
	| { readonly status: "ok"; readonly assignments: readonly RoleAssignment[] }
	| {
			readonly status: "unavailable";
			readonly reason:
				| "unknown_role"
				| "invalid_expiry"
				| "assignment_cap"
				| "incomplete_chain"
				/** A live, applicable row of the requesting principals names a retired custom role. */
				| "retired_role";
	  };

/** Marks a row whose label names a retired custom role of its scope type. */
const RETIRED = "\u0000retired";

/**
 * IN-1..IN-5: the assignments for one check of `chain[0]` (target first, then its complete chain to
 * the root, read at one read point). Identity assignments first, then the direct owner's `self`
 * assignment (ownership never inherits, IN-3), then memberships on the target as `self`, and, only
 * when the target's type inherits, memberships stored on each ancestor as `descendants` scoped to
 * that ancestor (IN-2). One instant judges every expiry (IN-5); an unusable expiry or unknown label
 * makes the whole projection unavailable (EX-3); more than 256 raw entries is unavailable, never
 * truncated.
 */
export function projectInheritedAssignments(input: {
	readonly membershipEnds?: Map<RoleAssignment, number>;
	readonly chain: readonly HierarchyRef[];
	readonly inheritingTypes: ReadonlySet<string>;
	readonly configurations: (type: string) => InheritanceTypeConfiguration | undefined;
	readonly principals: readonly ResourceRef[];
	readonly subject: ResourceRef;
	readonly identityAssignments: readonly RoleAssignment[];
	readonly owner: ResourceRef | undefined;
	readonly memberships: readonly ScopedMembership[];
	readonly now: number;
}): InheritedProjection {
	const [target] = input.chain;
	if (!target || !Number.isFinite(input.now))
		return { status: "unavailable", reason: "incomplete_chain" };
	const targetConfiguration = input.configurations(target.type);
	if (!targetConfiguration) return { status: "unavailable", reason: "unknown_role" };
	const inherits = input.inheritingTypes.has(target.type);
	const assignments: RoleAssignment[] = [...input.identityAssignments];
	if (input.owner && sameRef(input.owner, input.subject)) {
		assignments.push({
			subject: input.owner,
			role: targetConfiguration.ownershipRole,
			scope: { resource: { type: target.type, id: target.id }, appliesTo: "self" },
		});
	}
	// EX-3: every row the resolver was handed is validated (scope on the chain, usable expiry)
	// BEFORE any applicability filtering, so an unexpectedly broad or malformed read can never pass
	// unnoticed just because the row would not have applied.
	const positions: number[] = [];
	const live: boolean[] = [];
	const roles: string[] = [];
	for (const membership of input.memberships) {
		const position = input.chain.findIndex((ref) => sameRef(ref, membership.scope));
		if (position < 0) return { status: "unavailable", reason: "incomplete_chain" };
		// A stored label its scope type does not configure is unusable evidence, whoever it names.
		const configuration = input.configurations(membership.scope.type);
		const role =
			configuration && Object.hasOwn(configuration.memberRoles, membership.role)
				? configuration.memberRoles[membership.role]
				: configuration?.unavailableRoles?.has(membership.role) === true
					? RETIRED
					: undefined;
		if (!role) return { status: "unavailable", reason: "unknown_role" };
		roles.push(role);
		let rowLive = true;
		if (membership.expiresAt !== undefined) {
			const at = membershipEnd(membership);
			if (!Number.isFinite(at)) return { status: "unavailable", reason: "invalid_expiry" };
			rowLive = at > input.now;
		}
		positions.push(position);
		live.push(rowLive);
	}
	for (const [index, membership] of input.memberships.entries()) {
		if (!input.principals.some((principal) => sameRef(principal, membership.subject))) continue;
		const position = positions[index] ?? -1;
		if (position > 0 && !inherits) continue;
		if (!live[index]) continue;
		const role = roles[index];
		if (!role) return { status: "unavailable", reason: "unknown_role" };
		if (role === RETIRED) return { status: "unavailable", reason: "retired_role" };
		const assignment: RoleAssignment = {
			subject: membership.subject,
			role,
			scope: {
				resource: { type: membership.scope.type, id: membership.scope.id },
				appliesTo: position === 0 ? "self" : "descendants",
			},
		};
		input.membershipEnds?.set(assignment, membershipEnd(membership));
		assignments.push(assignment);
	}
	if (assignments.length > MAX_BINDING_ASSIGNMENTS)
		return { status: "unavailable", reason: "assignment_cap" };
	return { status: "ok", assignments: Object.freeze(assignments) };
}

/** The actor's complete tenant-wide evidence for DS-2 steps 2–4 and the move proof. */
export interface ActorAuthorityEvidence {
	readonly identityEnds?: ReadonlyMap<RoleAssignment, number>;
	readonly principals: readonly ResourceRef[];
	/** The complete identity assignment list (may be empty, never partial). */
	readonly identityAssignments: readonly RoleAssignment[];
	/** Every live membership of every actor principal anywhere in the tenant, policy role resolved. */
	readonly memberships: readonly {
		readonly scope: HierarchyRef;
		readonly subject: ResourceRef;
		readonly policyRole: string;
		readonly expiresAt?: number;
	}[];
	/** Resource types on which the direct actor owns at least one live resource. */
	readonly ownedTypes: readonly string[];
	/** `true` only when the projections above are complete and unexceeded (no overflow row). */
	readonly complete: boolean;
}

export type ProofResult = "ok" | "forbidden" | "unavailable";

/** DS-2 step 3 / §4 step 4: no actor principal deny for any permission anywhere, ownership roles included. */
function noActorDeny(
	policy: RolebookPolicy,
	evidence: ActorAuthorityEvidence,
	ownershipRoleOf: (type: string) => string | undefined,
	permissions: readonly string[],
): ProofResult {
	for (const assignment of evidence.identityAssignments) {
		if (!evidence.principals.some((principal) => sameRef(principal, assignment.subject))) continue;
		const denies = roleDeniesAny(policy, assignment.role, permissions);
		if (denies === undefined) return "unavailable";
		if (denies) return "forbidden";
	}
	for (const membership of evidence.memberships) {
		const denies = roleDeniesAny(policy, membership.policyRole, permissions);
		if (denies === undefined) return "unavailable";
		if (denies) return "forbidden";
	}
	for (const type of evidence.ownedTypes) {
		const role = ownershipRoleOf(type);
		if (role === undefined) return "unavailable";
		const denies = roleDeniesAny(policy, role, permissions);
		if (denies === undefined) return "unavailable";
		if (denies) return "forbidden";
	}
	return "ok";
}

/**
 * DS-2 steps 2, 3 and 4 for handing out `roleName` at scope F (`chainOfF`: F first, then its complete
 * chain). Step 1 (today's management check and ceiling on the actor's full inherited binding) is a
 * real Core decision the caller makes and is not repeated here. F's owner is not exempt; ownership
 * never satisfies step 2.
 *
 * `evidence` is the complete PRE-state (before the mutation). `postMemberships`, when given, is the
 * caller's ACTUAL post-state membership list (derived from the SQL mutation semantics: replace,
 * append or unchanged — never a blind append): it replaces the memberships for steps 3 (deny) and
 * 4 (bound) only. Step 2 always runs on the pre-state: a planned row can never prove the allow that
 * hands it out (B1).
 */
export function delegableScopeProof(input: {
	readonly policy: RolebookPolicy;
	readonly graph: HierarchyTypeGraph;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly roleName: string;
	readonly chainOfF: readonly HierarchyRef[];
	readonly evidence: ActorAuthorityEvidence;
	readonly ownershipRoleOf: (type: string) => string | undefined;
	readonly term?: {
		readonly end: number;
		readonly target: ResourceRef | undefined;
		readonly currentRole: string | undefined;
		readonly currentEnd: number;
		readonly principalEnd: (principal: ResourceRef) => number;
	};
	readonly postMemberships?: ActorAuthorityEvidence["memberships"];
}): ProofResult {
	const [scope] = input.chainOfF;
	if (!scope || !input.evidence.complete) return "unavailable";
	const postEvidence: ActorAuthorityEvidence =
		input.postMemberships === undefined
			? input.evidence
			: { ...input.evidence, memberships: input.postMemberships };
	const reaching = reachingPermissions(
		input.policy,
		input.graph,
		input.inheritingTypes,
		input.roleName,
		scope.type,
	);
	if (reaching === undefined) return "unavailable";
	if (reaching.length === 0) return "ok";
	// Step 4: complete, bounded binding admission on the POST state (raw count before deduplication).
	if (
		postEvidence.identityAssignments.length + postEvidence.memberships.length >
		MAX_PROOF_ASSIGNMENTS
	)
		return "unavailable";
	const atOrAbove = (ref: HierarchyRef) => input.chainOfF.some((chain) => sameRef(chain, ref));
	// Step 2: for every reaching P, an unrestricted allow held at or above F — PRE-state only.
	for (const permission of reaching) {
		const term = input.term;
		let requiredEnd = term?.end ?? Infinity;
		if (Number.isNaN(requiredEnd)) return "unavailable";
		const currentRole = term?.currentRole;
		if (currentRole && term && term.currentEnd >= requiredEnd) {
			const rules = effectiveRules(input.policy, input.roleName);
			if (!rules) return "unavailable";
			if (
				rules.every(
					(rule) =>
						!namesPermission(rule, permission) ||
						permissionsAboveTemplate(input.policy, currentRole, rule, rules)?.includes(
							permission,
						) === false,
				)
			)
				requiredEnd = -Infinity;
		}
		let held = false;
		for (const assignment of input.evidence.identityAssignments) {
			if (held) break;
			if (!input.evidence.principals.some((principal) => sameRef(principal, assignment.subject)))
				continue;
			if (assignment.scope.appliesTo !== "descendants" || !atOrAbove(assignment.scope.resource))
				continue;
			const sourceEnd = Math.min(
				term?.principalEnd(assignment.subject) ?? Infinity,
				input.evidence.identityEnds?.get(assignment) ?? Infinity,
			);
			if (!validEnd(sourceEnd)) return "unavailable";
			if (sourceEnd < requiredEnd) continue;
			const allows = roleHasUnrestrictedAllow(input.policy, assignment.role, permission);
			if (allows === undefined) return "unavailable";
			held = allows;
		}
		for (const membership of input.evidence.memberships) {
			if (held) break;
			if (!atOrAbove(membership.scope)) continue;
			if (
				term?.target &&
				sameRef(scope, membership.scope) &&
				sameRef(term.target, membership.subject)
			)
				continue;
			const sourceEnd = Math.min(
				term?.principalEnd(membership.subject) ?? Infinity,
				membership.expiresAt ?? Infinity,
			);
			if (!validEnd(sourceEnd)) return "unavailable";
			if (sourceEnd < requiredEnd) continue;
			const allows = roleHasUnrestrictedAllow(input.policy, membership.policyRole, permission);
			if (allows === undefined) return "unavailable";
			held = allows;
		}
		if (!held) return "forbidden";
	}
	// Step 3: no deny-carrying role for any reaching P anywhere, on the POST state.
	return noActorDeny(input.policy, postEvidence, input.ownershipRoleOf, reaching);
}

/**
 * R6 §4 conservative move proof for moving M (type `movedType`) from under `oldChain` to under
 * `newChain` (each: the parent first, then its complete chain; empty for a root position).
 * Π(M): every concrete permission of every declared type at or below M's type. For every π some
 * actor principal holds an unrestricted allow naming π at a scope that is an ancestor of BOTH
 * positions: identity `descendants` assignments count; live memberships count only when π's type
 * inherits; ownership never counts. With no common ancestor the allow may be on M or a pre-move
 * ancestor and the caller must ALSO pass the bootstrap-authority action (`requiresBootstrap`).
 * No actor-principal deny-carrying role may exist anywhere for Π(M). Over-refuses by design.
 */
export function moveProof(input: {
	readonly policy: RolebookPolicy;
	readonly graph: HierarchyTypeGraph;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly moved: HierarchyRef;
	readonly oldChain: readonly HierarchyRef[];
	readonly newChain: readonly HierarchyRef[];
	/** Positive authority belongs to the represented subject on a delegated move. */
	readonly evidence: ActorAuthorityEvidence;
	/** Complete tenant-wide evidence for each delegate, root to leaf, on delegated moves. */
	readonly delegateEvidence?: readonly ActorAuthorityEvidence[];
	readonly ownershipRoleOf: (type: string) => string | undefined;
}): { readonly result: ProofResult; readonly requiresBootstrap: boolean } {
	if (input.evidence.complete !== true) return { result: "unavailable", requiresBootstrap: false };
	if (
		input.evidence.identityAssignments.length + input.evidence.memberships.length >
		MAX_PROOF_ASSIGNMENTS
	)
		return { result: "unavailable", requiresBootstrap: false };
	const types = typesAtOrBelow(input.graph, Object.keys(input.policy.resources), input.moved.type);
	const permissions: string[] = [];
	for (const type of types) {
		const definition = input.policy.resources[type];
		if (!definition) return { result: "unavailable", requiresBootstrap: false };
		for (const action of definition.actions) permissions.push(`${type}:${action}`);
	}
	const common = input.oldChain.filter((ref) =>
		input.newChain.some((other) => sameRef(other, ref)),
	);
	const requiresBootstrap = common.length === 0;
	if (input.delegateEvidence !== undefined) {
		if (requiresBootstrap) return { result: "forbidden", requiresBootstrap };
		if (
			input.delegateEvidence.length === 0 ||
			input.delegateEvidence.length > DELEGATION_LIMITS.maxChainLength
		)
			return { result: "unavailable", requiresBootstrap };
		for (const delegate of input.delegateEvidence) {
			if (
				delegate.complete !== true ||
				delegate.identityAssignments.length + delegate.memberships.length > MAX_PROOF_ASSIGNMENTS
			)
				return { result: "unavailable", requiresBootstrap };
			const veto = noActorDeny(input.policy, delegate, input.ownershipRoleOf, permissions);
			if (veto !== "ok") return { result: veto, requiresBootstrap };
		}
	}
	// Without a common ancestor, the allow may sit on M itself or a pre-move ancestor.
	const eligible = requiresBootstrap ? [input.moved, ...input.oldChain] : common;
	const isEligible = (ref: ResourceRef) => eligible.some((candidate) => sameRef(candidate, ref));
	for (const permission of permissions) {
		const type = permission.slice(0, permission.indexOf(":"));
		let held = false;
		for (const assignment of input.evidence.identityAssignments) {
			if (held) break;
			if (!input.evidence.principals.some((principal) => sameRef(principal, assignment.subject)))
				continue;
			// A self assignment cannot stand in for descendants of M.
			if (assignment.scope.appliesTo !== "descendants" || !isEligible(assignment.scope.resource))
				continue;
			const allows = roleHasUnrestrictedAllow(input.policy, assignment.role, permission);
			if (allows === undefined) return { result: "unavailable", requiresBootstrap };
			held = allows;
		}
		if (input.inheritingTypes.has(type)) {
			for (const membership of input.evidence.memberships) {
				if (held) break;
				if (!isEligible(membership.scope)) continue;
				const allows = roleHasUnrestrictedAllow(input.policy, membership.policyRole, permission);
				if (allows === undefined) return { result: "unavailable", requiresBootstrap };
				held = allows;
			}
		}
		if (!held) return { result: "forbidden", requiresBootstrap };
	}
	return {
		result: noActorDeny(input.policy, input.evidence, input.ownershipRoleOf, permissions),
		requiresBootstrap,
	};
}

/**
 * IN-7 inventory classification of one stored membership row (expired rows included: renewing one
 * must not evade re-admission). A row blocks activation when its scope inherits under the proposed
 * configuration and its role carries any reaching allow. Unknown labels are unavailable.
 */
export function classifyInventoryRow(input: {
	readonly policy: RolebookPolicy;
	readonly graph: HierarchyTypeGraph;
	readonly inheritingTypes: ReadonlySet<string>;
	readonly configuration: InheritanceTypeConfiguration | undefined;
	readonly scopeType: string;
	readonly role: string;
}): "clear" | "blocking" | "unavailable" {
	if (!isInheritingScope(input.graph, input.inheritingTypes, input.scopeType)) return "clear";
	const policyRole =
		input.configuration && Object.hasOwn(input.configuration.memberRoles, input.role)
			? input.configuration.memberRoles[input.role]
			: undefined;
	// A proven tombstone (a custom role this tenant retired) grants nothing: clear. Any other label
	// the configuration cannot use, an undecodable live record included, is unavailable.
	if (!policyRole)
		return input.configuration?.retiredRoles?.has(input.role) === true ? "clear" : "unavailable";
	const reaching = reachingPermissions(
		input.policy,
		input.graph,
		input.inheritingTypes,
		policyRole,
		input.scopeType,
	);
	if (reaching === undefined) return "unavailable";
	return reaching.length > 0 ? "blocking" : "clear";
}
