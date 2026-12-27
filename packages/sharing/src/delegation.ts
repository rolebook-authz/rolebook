import type {
	BoundAuthorizer,
	PolicyRule,
	ResourceRef,
	RoleAssignment,
	RolebookPolicy,
	TrustedResource,
} from "@rolebook/core";
import { validEnd, validEpochMs } from "./epoch.js";
import { observedFactExpiries } from "./fact-expiry-seal.js";
import { sameRef } from "./refs.js";
import type { TenantPrincipal } from "./types.js";

/**
 * The delegation ceiling: an actor that is not the resource's owner can hand out, change, or take
 * away only access it holds itself on that resource. Sharing grants are made by less-trusted actors
 * than the owner, so a manager must never be able to mint a role stronger than its own.
 */
export interface DelegatingActor {
	readonly policy: RolebookPolicy;
	/** The actor's binding on this resource, exactly as its management check was bound. */
	readonly bound: BoundAuthorizer;
	readonly resource: TrustedResource;
	/** The assignments behind `bound`; only the ones applying to `principals` here are read. */
	readonly assignments: readonly RoleAssignment[];
	/** The acting subject first, then its groups. */
	readonly principals: readonly ResourceRef[];
}

/**
 * Every rule of a policy role and of the roles it inherits, each role read once. `undefined` when
 * the role or anything it inherits is missing from the policy, so a corrupt role is never mistaken
 * for an empty one.
 */
export function effectiveRules(
	policy: RolebookPolicy,
	roleName: string,
): readonly PolicyRule[] | undefined {
	const rules: PolicyRule[] = [];
	const visited = new Set<string>();
	const pending = [roleName];
	for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
		if (visited.has(name)) continue;
		visited.add(name);
		const role = Object.hasOwn(policy.roles, name) ? policy.roles[name] : undefined;
		if (!role) return undefined;
		rules.push(...role.rules);
		pending.push(...(role.inherits ?? []));
	}
	return rules;
}

/** Whether a policy role, with everything it inherits, contains any deny rule. */
export function roleHasDeny(policy: RolebookPolicy, roleName: string): boolean {
	const rules = effectiveRules(policy, roleName);
	return rules === undefined || rules.some((rule) => rule.effect === "deny");
}

/** The concrete permissions a rule names; `type:*` expands to every action the type declares. */
export function concretePermissions(
	policy: RolebookPolicy,
	permission: string,
): readonly string[] | undefined {
	const separator = permission.indexOf(":");
	const type = permission.slice(0, separator);
	const action = permission.slice(separator + 1);
	const definition = Object.hasOwn(policy.resources, type) ? policy.resources[type] : undefined;
	if (separator <= 0 || !definition) return undefined;
	return action === "*"
		? definition.actions.map((declared) => `${type}:${declared}`)
		: [permission];
}

/** Structural equality of JSON-like policy values, so two identical conditions compare equal. */
function sameValue(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		return (
			Array.isArray(left) &&
			Array.isArray(right) &&
			left.length === right.length &&
			left.every((item, index) => sameValue(item, right[index]))
		);
	}
	if (left === null || right === null || typeof left !== "object" || typeof right !== "object")
		return false;
	const leftRecord = left as Readonly<Record<string, unknown>>;
	const rightRecord = right as Readonly<Record<string, unknown>>;
	const keys = Object.keys(leftRecord);
	return (
		keys.length === Object.keys(rightRecord).length &&
		keys.every(
			(key) => Object.hasOwn(rightRecord, key) && sameValue(leftRecord[key], rightRecord[key]),
		)
	);
}

/** Whether two rules are the same rule: effect, permission, condition, and fields. */
function sameRule(left: PolicyRule, right: PolicyRule): boolean {
	return (
		left.effect === right.effect &&
		left.permission === right.permission &&
		sameValue(left.where, right.where) &&
		sameValue(left.fields, right.fields)
	);
}

function permissionType(permission: string): string {
	return permission.slice(0, permission.indexOf(":"));
}

/** Whether a rule names a concrete permission, directly or through its type's wildcard. */
export function namesPermission(rule: PolicyRule, permission: string): boolean {
	return rule.permission === permission || rule.permission === `${permissionType(permission)}:*`;
}

export function assignmentApplies(
	resource: TrustedResource,
	principals: readonly ResourceRef[],
	assignment: RoleAssignment,
): boolean {
	const { scope, subject } = assignment;
	return (
		principals.some((principal) => sameRef(principal, subject)) &&
		(sameRef(scope.resource, resource.ref) ||
			(scope.appliesTo === "descendants" &&
				resource.ancestors.some((ancestor) => sameRef(ancestor, scope.resource))))
	);
}

/**
 * The rules of every role the actor holds on this resource: assignments to the actor or one of its
 * groups, scoped to the resource itself or to an ancestor with `appliesTo: "descendants"`. The
 * management check has already bound, and so validated, every one of these assignments.
 */
function rulesHeldHere(actor: DelegatingActor): readonly PolicyRule[] | undefined {
	const rules: PolicyRule[] = [];
	for (const assignment of actor.assignments) {
		if (!assignmentApplies(actor.resource, actor.principals, assignment)) continue;
		const held = effectiveRules(actor.policy, assignment.role);
		if (!held) return undefined;
		rules.push(...held);
	}
	return rules;
}

/**
 * The rule-level test for handing out one concrete permission through allow rule `granted`, to a
 * recipient that ends up with the rules `carried`:
 *
 * - the actor holds an allow naming the permission here that is unconditional and field-free, or
 *   carries exactly the granted rule's condition and fields. A conditional allow that merely holds
 *   right now therefore never covers a broader grant; and
 * - every deny the actor holds here naming the permission is carried, identically, to the
 *   recipient, which is then restricted exactly as the actor is.
 */
function holdsRule(
	held: readonly PolicyRule[],
	granted: PolicyRule,
	permission: string,
	carried: readonly PolicyRule[],
): boolean {
	const allowed = held.some(
		(rule) =>
			rule.effect === "allow" &&
			namesPermission(rule, permission) &&
			((rule.where === undefined && rule.fields === undefined) ||
				(sameValue(rule.where, granted.where) && sameValue(rule.fields, granted.fields))),
	);
	return (
		allowed &&
		held.every(
			(rule) =>
				rule.effect !== "deny" ||
				!namesPermission(rule, permission) ||
				carried.some((candidate) => sameRule(candidate, rule)),
		)
	);
}

/**
 * Whether the actor covers an allow rule handed to a recipient that ends up with `carried`. Each
 * concrete permission the rule names, a `type:*` wildcard expanded, must pass `holdsRule`. A
 * permission on this resource's own type must also be allowed now by a real, resource-wide
 * Rolebook decision for the actor, bound exactly as its management check was. Permissions on a
 * descendant type cannot be checked against this resource, so the rule-level test is all they get.
 * The actor's held rules and decisions are computed once per coverage.
 */
function coverage(actor: DelegatingActor) {
	const held = rulesHeldHere(actor);
	const ownType = actor.resource.ref.type;
	const decided = new Map<string, boolean>();
	const decide = (permission: string): boolean => {
		let allowed = decided.get(permission);
		if (allowed === undefined) {
			allowed = actor.bound.check({ permission, resource: actor.resource }).allowed;
			decided.set(permission, allowed);
		}
		return allowed;
	};
	return (granted: PolicyRule, carried: readonly PolicyRule[]): boolean => {
		const permissions = concretePermissions(actor.policy, granted.permission);
		if (!held || !permissions) return false;
		return permissions.every(
			(permission) =>
				holdsRule(held, granted, permission, carried) &&
				(permissionType(permission) !== ownType || decide(permission)),
		);
	};
}

/**
 * Whether the actor holds everything a policy role allows on this resource: every allow rule of
 * the role, inherited ones included, is covered for a recipient carrying the role's own rules.
 * Anything that cannot be established is not covered.
 */
export function actorCoversRole(actor: DelegatingActor, roleName: string): boolean {
	const granted = effectiveRules(actor.policy, roleName);
	if (!granted) return false;
	const covers = coverage(actor);
	return granted.every((rule) => rule.effect !== "allow" || covers(rule, granted));
}

/**
 * The concrete permissions of `rule` that a role built on `templateRole` may not carry. Empty:
 * within the ceiling. `undefined`: the template cannot be resolved. A deny rule is always within.
 */
export function permissionsAboveTemplate(
	policy: RolebookPolicy,
	templateRole: string,
	rule: PolicyRule,
	carried: readonly PolicyRule[],
): readonly string[] | undefined {
	const held = effectiveRules(policy, templateRole);
	if (!held) return undefined;
	if (rule.effect === "deny") return [];
	const perms = concretePermissions(policy, rule.permission);
	const names = perms ?? [rule.permission];
	return Object.freeze(
		names.filter((permission) => !holdsRule(held, rule, permission, carried)).sort(),
	);
}

/**
 * A custom role's direct rules: the template's effective denies first, duplicates dropped, then the
 * operator's rules that are not already one of those denies.
 */
export function templateDerivedRules(
	policy: RolebookPolicy,
	templateRole: string,
	operatorRules: readonly PolicyRule[],
): readonly PolicyRule[] | undefined {
	const template = effectiveRules(policy, templateRole);
	if (!template) return undefined;
	const denies: PolicyRule[] = [];
	for (const rule of template) {
		if (rule.effect !== "deny") continue;
		if (denies.some((deny) => sameRule(deny, rule))) continue;
		denies.push(rule);
	}
	const operators = operatorRules.filter((rule) => !denies.some((deny) => sameRule(deny, rule)));
	return Object.freeze([...denies, ...operators]);
}

/** Source lifetimes and the binding used to recheck authority on each interval. */
export interface DelegationSources {
	readonly membershipEnds: ReadonlyMap<RoleAssignment, number>;
	readonly identityEnds?: ReadonlyMap<RoleAssignment, number>;
	readonly principalEnd: (subject: ResourceRef) => number;
	readonly actorEnd: number;
	readonly rebind: (assignments: readonly RoleAssignment[]) => BoundAuthorizer;
}

export interface DelegationChange {
	readonly now: number;
	readonly management: string;
	readonly target: ResourceRef | undefined;
	readonly current: string | undefined;
	readonly currentEnd: number;
	readonly next: string | undefined;
	readonly nextEnd: number;
}

/**
 * What replacing the rules `before` with `after` hands out, as allow rules the actor must cover:
 * each permission a new allow adds, then each deny it lifts. `undefined` when a permission cannot
 * be resolved against the policy.
 */
function ruleDifference(
	policy: RolebookPolicy,
	before: readonly PolicyRule[],
	after: readonly PolicyRule[],
	guard: "allow" | "deny" | "both",
): readonly PolicyRule[] | undefined {
	const obligations: PolicyRule[] = [];
	for (const rule of guard === "deny" ? [] : after) {
		if (rule.effect !== "allow") continue;
		const permissions = concretePermissions(policy, rule.permission);
		if (!permissions) return undefined;
		for (const permission of permissions) {
			if (!holdsRule(before, rule, permission, after)) obligations.push({ ...rule, permission });
		}
	}
	for (const rule of guard === "allow" ? [] : before) {
		if (rule.effect === "deny" && !after.some((candidate) => sameRule(rule, candidate)))
			obligations.push({ effect: "allow", permission: rule.permission });
	}
	return obligations;
}

/** Check the post-state minus the pre-state on each interval of constant live evidence. */
export function temporalCeiling(
	actor: DelegatingActor,
	sources: DelegationSources,
	change: DelegationChange,
	guard: "allow" | "deny" | "both" = "both",
): boolean {
	const { now, currentEnd, nextEnd } = change;
	if (!validEpochMs(now) || ![currentEnd, nextEnd, sources.actorEnd].every(validEnd)) return false;
	const current = change.current === undefined ? [] : effectiveRules(actor.policy, change.current);
	const next = change.next === undefined ? [] : effectiveRules(actor.policy, change.next);
	if (!current || !next || actor.assignments.length > 256) return false;
	const starts = new Set([now]);
	const add = (end: number) => {
		if (Number.isFinite(end) && end > now && end < Math.max(currentEnd, nextEnd)) starts.add(end);
	};
	for (const end of [currentEnd, nextEnd, sources.actorEnd]) add(end);
	const sourcesHere = [];
	const excludedDenies: { end: number; rule: PolicyRule }[] = [];
	for (const assignment of actor.assignments) {
		if (!assignmentApplies(actor.resource, actor.principals, assignment)) continue;
		const membershipEnd = sources.membershipEnds.get(assignment);
		const end = Math.min(
			membershipEnd ?? Infinity,
			sources.identityEnds?.get(assignment) ?? Infinity,
			sources.principalEnd(assignment.subject),
		);
		if (!validEnd(end)) return false;
		if (
			membershipEnd !== undefined &&
			change.target &&
			sameRef(assignment.scope.resource, actor.resource.ref) &&
			sameRef(assignment.subject, change.target)
		) {
			const rules = effectiveRules(actor.policy, assignment.role);
			if (!rules) return false;
			for (const rule of rules) {
				if (rule.effect !== "deny") continue;
				excludedDenies.push({ end, rule });
				add(end);
			}
			continue;
		}

		add(end);
		sourcesHere.push({ assignment, end });
	}
	// Core admits at most 256 assignments. Bound the number of independent Core rebindings too.
	if (starts.size > 64) return false;
	// The rule difference depends only on which of the two roles are live, so intervals share it.
	// The actor's authority is never shared: every interval below rebinds and checks its own.
	const differences = new Map<number, readonly PolicyRule[]>();
	for (const start of [...starts].sort((a, b) => a - b)) {
		const beforeLive = start < currentEnd;
		const afterLive = start < nextEnd;
		const after = afterLive ? next : [];
		const pair = (beforeLive ? 1 : 0) + (afterLive ? 2 : 0);
		let obligations = differences.get(pair);
		if (!obligations) {
			obligations = ruleDifference(actor.policy, beforeLive ? current : [], after, guard);
			if (!obligations) return false;
			differences.set(pair, obligations);
		}
		if (
			!obligations.length &&
			!(
				guard !== "deny" &&
				change.next !== undefined &&
				afterLive &&
				(change.current === undefined || !beforeLive)
			)
		)
			continue;
		if (start >= sources.actorEnd) return false;
		// This row cannot supply an allow for its own mutation. Its active denies still bind
		// the actor, including when another source supplies the management permission.
		for (const { end, rule } of excludedDenies) {
			if (start >= end) continue;
			if (
				namesPermission(rule, change.management) ||
				obligations.some((obligation) =>
					concretePermissions(actor.policy, obligation.permission)?.some((permission) =>
						namesPermission(rule, permission),
					),
				)
			)
				return false;
		}
		const assignments = sourcesHere
			.filter((source) => source.end > start)
			.map((source) => source.assignment);
		const bound = sources.rebind(assignments);
		if (!bound.check({ permission: change.management, resource: actor.resource }).allowed)
			return false;
		const covers = coverage({ ...actor, assignments, bound });
		if (!obligations.every((rule) => covers(rule, after))) return false;
	}
	return true;
}

/** A subject fact limits the actor; group facts limit only assignments reached through that group. */
export function factDeadlines(principal: TenantPrincipal): (subject: ResourceRef) => number {
	const ends = new Map<string, number>();
	const key = (ref: ResourceRef) => JSON.stringify([ref.type, ref.id]);
	// Presence, validity, and the deadline all judge one observation per
	// fact: the principal's seal lookup when it carries one, else one live
	// read per distinct fact object. A fact with no seal observation is a
	// missing required observation: its end is unusable, exactly like a
	// malformed one, which the temporal ceiling refuses.
	let observed = observedFactExpiries(principal);
	if (observed === undefined) {
		const unusable: unknown[] = [];
		for (let index = 0; index < (principal.authorizationFacts?.length ?? 0); index += 1)
			unusable.push(Number.NaN);
		observed = unusable;
	}
	for (const [index, fact] of (principal.authorizationFacts ?? []).entries()) {
		const end: unknown = observed[index];
		if (end === undefined) continue;
		const id = key(fact.group ?? principal.subject);
		ends.set(id, validEpochMs(end) ? Math.min(ends.get(id) ?? Infinity, end) : Number.NaN);
	}
	return (subject) => ends.get(key(subject)) ?? Infinity;
}

/** Sub-millisecond ends require |millis| < 2^42 to distinguish adjacent microseconds. Unreadable ends propagate as NaN. */
export function preciseEnd(millis: number, remainder = 0): number {
	if (!Number.isInteger(remainder) || remainder < 0 || remainder > 999) return Number.NaN;
	if (!remainder) return millis;
	// Below 2^42 milliseconds adjacent microseconds remain distinct in binary64.
	return Math.abs(millis) < 2 ** 42 ? millis + remainder / 1000 : Number.NaN;
}
export function membershipEnd(row: {
	readonly expiresAt?: Date;
	readonly expiryRemainderMicros?: number;
}): number {
	const millis =
		row.expiresAt === undefined
			? Infinity
			: row.expiresAt instanceof Date
				? row.expiresAt.getTime()
				: Number.NaN;
	return preciseEnd(millis, row.expiryRemainderMicros);
}
export function instantEnd(instant: string): number {
	const micros = /\.\d{3}(\d{3})Z$/.exec(instant)?.[1];
	return preciseEnd(Date.parse(instant), Number(micros ?? 0));
}

/** Projection keys name a holder; an edge key also names the actor whose group reach expires. */
export function identityExpiryKey(subject: ResourceRef, group?: ResourceRef): string {
	return JSON.stringify(
		group ? [subject.type, subject.id, group.type, group.id] : [subject.type, subject.id],
	);
}

export function identityDeadlines(
	expiries: ReadonlyMap<string, readonly string[]> | undefined,
	party: ResourceRef,
	holder: ResourceRef,
): readonly string[] {
	return [
		...(expiries?.get(identityExpiryKey(holder)) ?? []),
		...(expiries?.get(identityExpiryKey(party, holder)) ?? []),
	];
}
export function identityEnd(
	expiries: ReadonlyMap<string, readonly string[]> | undefined,
	party: ResourceRef,
	holder: ResourceRef,
): number {
	return identityDeadlines(expiries, party, holder).reduce(
		(end, at) => Math.min(end, instantEnd(at)),
		Infinity,
	);
}

/** Expiry metadata stays alongside Core's strictly shaped assignment objects. */
export function identityAssignmentEnds(
	principal: TenantPrincipal,
): ReadonlyMap<RoleAssignment, number> {
	const ends = new Map<RoleAssignment, number>();
	if (!principal.assignmentExpiries) return ends;
	for (const [index, assignment] of principal.assignments.entries()) {
		// Providers may reuse the same immutable assignment object for multiple independent sources.
		const end = principal.assignmentExpiries[index] ?? Infinity;
		ends.set(assignment, Math.max(ends.get(assignment) ?? -Infinity, end));
	}
	return ends;
}
