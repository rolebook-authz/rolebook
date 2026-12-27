import type { PolicyCondition, PolicyRule, RolebookPolicy } from "../types.js";
import { validateCondition } from "./conditions.js";
import {
	fail,
	fieldPattern,
	hasOwn,
	MAX,
	type Plain,
	POLICY_SNAPSHOT,
	permission,
	plain,
	policyName,
	snapshot,
} from "./input.js";

/** One validated field pattern, split into segments once at compile time. */
export type FieldPattern = Readonly<{
	segments: readonly string[];
	/** Whether any segment is `**`, the only one that can match more than one way. */
	hasGlobstar: boolean;
}>;

export type CompiledRule = Readonly<{
	id: string;
	effect: "allow" | "deny";
	permission: string;
	/** `permission` split once at compile time, so matching never re-parses it per check. */
	resourceType: string;
	/** The concrete action, or `*` for an action wildcard. */
	action: string;
	where?: PolicyCondition;
	fields?: readonly string[];
	/** `fields` in the same order, present exactly when `fields` is. Never leaves the evaluator. */
	fieldPatterns?: readonly FieldPattern[];
	role: string;
}>;

export interface CompiledPolicy {
	readonly policy: Readonly<RolebookPolicy>;
	readonly roles: ReadonlyMap<string, readonly CompiledRule[]>;
}

/** Ascending positions in one role closure, by resource type and then by action or `*`. */
export type RulePositions = ReadonlyMap<string, ReadonlyMap<string, readonly number[]>>;

/**
 * Where a closure's rules for one permission are. It holds positions, never rules, so the closure
 * stays the only source of a rule. An action wildcard is listed once under `*` and never expanded
 * over the declared actions, so an index has exactly one entry for each rule of its closure.
 */
export interface ClosureIndex {
	readonly allow: RulePositions;
	readonly deny: RulePositions;
}

/**
 * The largest closure that is walked instead of indexed. Measured locally with no index and with
 * cutoffs of 32 and 64: up to here a walk adds little to a check, while the maps would add the most
 * compile time and memory for each rule. Beyond it the walk soon dominates the check.
 */
export const UNINDEXED_CLOSURE_RULES = 32;

// Keyed by the frozen closure itself, so an index can only ever answer for the rules it was built
// from. A closure that compilation did not produce has none and is walked.
const closureIndexes = new WeakMap<readonly CompiledRule[], ClosureIndex>();

export function closureIndex(closure: readonly CompiledRule[]): ClosureIndex | undefined {
	return closureIndexes.get(closure);
}

function indexClosure(closure: readonly CompiledRule[]): ClosureIndex {
	const index = {
		allow: new Map<string, Map<string, number[]>>(),
		deny: new Map<string, Map<string, number[]>>(),
	};
	for (const [position, { effect, resourceType, action }] of closure.entries()) {
		let byAction = index[effect].get(resourceType);
		if (!byAction) index[effect].set(resourceType, (byAction = new Map()));
		const positions = byAction.get(action);
		if (positions) positions.push(position);
		else byAction.set(action, [position]);
	}
	return index;
}

// Cache canonical frozen policies only; caller-owned mutable inputs must be snapshotted again.
const compiledPolicies = new WeakMap<object, CompiledPolicy>();

export function resourceIsWithinScope(
	resourceType: string,
	scope: string,
	resources: Plain,
): boolean {
	let current: string | undefined = resourceType;
	while (current !== undefined) {
		if (current === scope) return true;
		current = (resources[current] as Plain).parent as string | undefined;
	}
	return false;
}

function validateRule(
	value: unknown,
	resources: Plain,
	scope: string,
	role: string,
	index: number,
): asserts value is PolicyRule {
	const site = { role, rule: index };
	if (
		!plain(value) ||
		Object.keys(value).some(
			(key) => key !== "effect" && key !== "permission" && key !== "where" && key !== "fields",
		) ||
		(value.effect !== "allow" && value.effect !== "deny") ||
		!permission(value.permission, true)
	)
		fail("rule is malformed", "MALFORMED_RULE", site);
	const [resourceType, action] = value.permission.split(":") as [string, string];
	if (
		!hasOwn(resources, resourceType) ||
		!plain(resources[resourceType]) ||
		!Array.isArray(resources[resourceType].actions) ||
		(action !== "*" && !resources[resourceType].actions.includes(action))
	)
		fail("rule permission is not declared", "MALFORMED_RULE", { resource: resourceType, ...site });
	if (!resourceIsWithinScope(resourceType, scope, resources))
		fail("rule permission is outside the role scope", "MALFORMED_RULE", {
			resource: resourceType,
			...site,
		});
	if (hasOwn(value, "where")) validateCondition(value.where, role, index);
	if (hasOwn(value, "fields")) {
		if (
			!Array.isArray(value.fields) ||
			value.fields.length === 0 ||
			value.fields.length > MAX.fields ||
			Object.keys(value.fields).length !== value.fields.length ||
			!value.fields.every(fieldPattern)
		)
			fail("rule fields are malformed", "MALFORMED_RULE", site);
	}
}

interface PolicyEnvelope {
	readonly policy: Plain;
	readonly resources: Plain;
	readonly roles: Plain;
}

/** Snapshot the raw policy and check its envelope: only known top-level keys, a bounded version. */
function snapshotPolicy(input: unknown): PolicyEnvelope {
	let policy: Plain;
	try {
		policy = snapshot(input, POLICY_SNAPSHOT) as Plain;
	} catch (error) {
		fail(
			error instanceof Error ? error.message : "policy snapshot is malformed",
			"MALFORMED_POLICY",
		);
	}
	if (
		!plain(policy) ||
		Object.keys(policy).some(
			(key) => key !== "version" && key !== "resources" && key !== "roles",
		) ||
		!plain(policy.resources) ||
		!plain(policy.roles)
	)
		fail("policy requires resources and roles", "MALFORMED_POLICY");
	if (
		hasOwn(policy, "version") &&
		(typeof policy.version !== "string" ||
			policy.version.length === 0 ||
			policy.version.length > MAX.string)
	)
		fail("version is malformed", "MALFORMED_POLICY");
	return { policy, resources: policy.resources, roles: policy.roles };
}

function validateResourceDefinition(
	resourceType: string,
	descriptor: unknown,
	resources: Plain,
): void {
	if (
		!policyName(resourceType) ||
		!plain(descriptor) ||
		Object.keys(descriptor).some(
			(key) => key !== "actions" && key !== "parent" && key !== "recursive",
		) ||
		// core.recursive-ancestry/1: the flag has exactly one spelling, the literal `true`.
		(hasOwn(descriptor, "recursive") && descriptor.recursive !== true) ||
		!Array.isArray(descriptor.actions) ||
		descriptor.actions.length === 0 ||
		descriptor.actions.length > MAX.array ||
		Object.keys(descriptor.actions).length !== descriptor.actions.length ||
		!descriptor.actions.every(policyName) ||
		new Set(descriptor.actions).size !== descriptor.actions.length ||
		(hasOwn(descriptor, "parent") &&
			(!policyName(descriptor.parent) || !hasOwn(resources, descriptor.parent)))
	)
		fail("resource definition is malformed", "MALFORMED_RESOURCE", { resource: resourceType });
}

function assertAcyclicParents(resourceType: string, resources: Plain): void {
	const seen = new Set<string>();
	let current: string | undefined = resourceType;
	while (current) {
		if (seen.has(current))
			fail("resource parents contain a cycle", "MALFORMED_RESOURCE", { resource: resourceType });
		seen.add(current);
		const resourceDefinition = resources[current] as Plain;
		current = resourceDefinition.parent as string | undefined;
	}
	if (seen.size - 1 > MAX.ancestry)
		fail("resource parent chain exceeds the ancestry limit", "MALFORMED_RESOURCE", {
			resource: resourceType,
		});
}

/** Validate every resource definition first, then reject parent chains that loop. */
function validateResources(resources: Plain): void {
	const resourceTypes = Object.keys(resources);
	if (resourceTypes.length === 0 || resourceTypes.length > MAX.resourceDefinitions)
		fail("resources are malformed", "MALFORMED_RESOURCE");
	for (const resourceType of resourceTypes)
		validateResourceDefinition(resourceType, resources[resourceType], resources);
	for (const resourceType of resourceTypes) assertAcyclicParents(resourceType, resources);
}

/** Validate one role's shape, inheritance, and rules. Returns its direct rule count. */
function validateRoleDefinition(
	roleName: string,
	definition: unknown,
	roles: Plain,
	resources: Plain,
): number {
	if (
		!policyName(roleName) ||
		!plain(definition) ||
		Object.keys(definition).some(
			(key) => key !== "scope" && key !== "inherits" && key !== "rules",
		) ||
		!policyName(definition.scope) ||
		!hasOwn(resources, definition.scope) ||
		!Array.isArray(definition.rules) ||
		definition.rules.length > MAX.rules ||
		Object.keys(definition.rules).length !== definition.rules.length
	)
		fail("role definition is malformed", "MALFORMED_ROLE", { role: roleName });
	if (
		hasOwn(definition, "inherits") &&
		(!Array.isArray(definition.inherits) ||
			Object.keys(definition.inherits).length !== definition.inherits.length ||
			!definition.inherits.every(policyName) ||
			new Set(definition.inherits).size !== definition.inherits.length)
	)
		fail("role inheritance is malformed", "MALFORMED_ROLE", { role: roleName });
	for (const inheritedRole of (definition.inherits ?? []) as string[]) {
		if (!hasOwn(roles, inheritedRole))
			fail("role inherits an unknown role", "MALFORMED_ROLE", { role: roleName });
		// Roles are validated in key order, so the inherited role may not have been checked yet:
		// read its scope only once it is known to be a plain object.
		const inherited = roles[inheritedRole];
		if (!plain(inherited))
			fail("role definition is malformed", "MALFORMED_ROLE", { role: inheritedRole });
		if (inherited.scope !== definition.scope)
			fail("inherited roles must have the same scope", "MALFORMED_ROLE", { role: roleName });
	}
	for (let index = 0; index < definition.rules.length; index++)
		validateRule(definition.rules[index], resources, definition.scope as string, roleName, index);
	return definition.rules.length;
}

/** Validate every role in order, bounding the policy's total direct rules as it goes. */
function validateRoles(roles: Plain, resources: Plain): string[] {
	const roleNames = Object.keys(roles);
	// Both keep the historical "roles are malformed" message; only the code tells them apart.
	if (roleNames.length === 0) fail("roles are malformed", "MALFORMED_ROLE");
	if (roleNames.length > MAX.roleDefinitions) fail("roles are malformed", "TOO_MANY_ROLES");
	let totalRules = 0;
	for (const roleName of roleNames) {
		totalRules += validateRoleDefinition(roleName, roles[roleName], roles, resources);
		if (totalRules > MAX.totalRules)
			fail("policy has too many rules", "TOO_MANY_RULES", { role: roleName });
	}
	return roleNames;
}

function compileFieldPattern(pattern: string): FieldPattern {
	const segments = Object.freeze(pattern.split("."));
	return Object.freeze({ segments, hasGlobstar: segments.includes("**") });
}

function compileRule(item: PolicyRule, roleName: string, index: number): CompiledRule {
	// validateRule has already proven this is exactly `resource:action`.
	const [resourceType, action] = item.permission.split(":") as [string, string];
	return Object.freeze({
		__proto__: null,
		...item,
		id: `${roleName}:${index}`,
		role: roleName,
		resourceType,
		action,
		...(Object.hasOwn(item, "fields") && item.fields
			? { fieldPatterns: Object.freeze(item.fields.map(compileFieldPattern)) }
			: {}),
	});
}

function compileOwnRules(
	roles: Plain,
	roleNames: readonly string[],
): Map<string, readonly CompiledRule[]> {
	const ownRules = new Map<string, readonly CompiledRule[]>();
	for (const roleName of roleNames) {
		const definition = roles[roleName] as Plain;
		ownRules.set(
			roleName,
			Object.freeze(
				(definition.rules as PolicyRule[]).map((item, index) => compileRule(item, roleName, index)),
			),
		);
	}
	return ownRules;
}

function compiledLimit(message: string, role: string): never {
	fail(message, "COMPILED_LIMIT_EXCEEDED", { role });
}

/**
 * Resolve each role's effective rules through its inheritance, rejecting cycles and bounding both
 * the per-role and the total compiled size.
 */
function compileRoleClosures(
	roles: Plain,
	roleNames: readonly string[],
	ownRules: ReadonlyMap<string, readonly CompiledRule[]>,
): Map<string, readonly CompiledRule[]> {
	let compiledWeight = 0;
	const compiledRoles = new Map<string, readonly CompiledRule[]>();
	const closure = (roleName: string, visiting = new Set<string>()): readonly CompiledRule[] => {
		const cached = compiledRoles.get(roleName);
		if (cached) return cached;
		if (visiting.has(roleName))
			fail("role inheritance contains a cycle", "MALFORMED_ROLE", { role: roleName });
		visiting.add(roleName);
		const definition = roles[roleName] as Plain;
		const effectiveRules = new Map<string, CompiledRule>();
		for (const parentRole of (definition.inherits ?? []) as string[]) {
			for (const inheritedRule of closure(parentRole, new Set(visiting)))
				effectiveRules.set(inheritedRule.id, inheritedRule);
		}
		for (const rule of ownRules.get(roleName) ?? []) effectiveRules.set(rule.id, rule);
		// Defensive: rule IDs are unique per direct rule and direct rules are capped at
		// MAX.totalRules, which equals this limit, so a valid policy cannot reach it today.
		if (effectiveRules.size > MAX.compiledRulesPerRole)
			compiledLimit("effective role rules exceed the compiled per-role limit", roleName);
		compiledWeight += effectiveRules.size;
		if (compiledWeight > MAX.compiledWeight)
			compiledLimit("policy exceeds the compiled complexity limit", roleName);
		const result = Object.freeze([...effectiveRules.values()]);
		if (result.length > UNINDEXED_CLOSURE_RULES) closureIndexes.set(result, indexClosure(result));
		compiledRoles.set(roleName, result);
		return result;
	};
	for (const roleName of roleNames) closure(roleName);
	return compiledRoles;
}

export function compilePolicy(input: unknown): CompiledPolicy {
	if (input !== null && typeof input === "object") {
		const cached = compiledPolicies.get(input);
		if (cached) return cached;
	}
	const { policy, resources, roles } = snapshotPolicy(input);
	validateResources(resources);
	const roleNames = validateRoles(roles, resources);
	const compiledRoles = compileRoleClosures(roles, roleNames, compileOwnRules(roles, roleNames));
	const result = Object.freeze({
		policy: policy as unknown as RolebookPolicy,
		roles: compiledRoles,
	});
	compiledPolicies.set(result.policy, result);
	return result;
}
