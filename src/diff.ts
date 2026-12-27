import { canonicalValueJson } from "./internal/canonical.js";
import type { CompiledRule } from "./internal/policy.js";
import { compilePolicy } from "./internal/policy.js";
import type {
	PolicyCondition,
	PolicyDiff,
	PolicyRule,
	ResourceDefinitionChange,
	RolebookPolicy,
	RoleDefinitionChange,
} from "./types.js";

/** Structural difference between two policies. Invalid input throws the same `Error` as `definePolicy()`. */
export function diffPolicies(from: RolebookPolicy, to: RolebookPolicy): PolicyDiff {
	const compiledFrom = compilePolicy(from);
	const compiledTo = compilePolicy(to);
	const fromPolicy = compiledFrom.policy;
	const toPolicy = compiledTo.policy;
	const version = labelChange(fromPolicy.version, toPolicy.version);
	const resources = diffResources(fromPolicy, toPolicy);
	const roles = diffRoles(fromPolicy, toPolicy, compiledFrom.roles, compiledTo.roles);
	const diff: PolicyDiff = {
		identical: [resources, roles].every(
			(delta) =>
				delta.added.length === 0 && delta.removed.length === 0 && delta.changed.length === 0,
		),
		resources,
		roles,
	};
	if (version) return Object.freeze({ ...diff, version });
	return Object.freeze(diff);
}

function labelChange(
	from: string | undefined,
	to: string | undefined,
): { readonly from?: string; readonly to?: string } | undefined {
	if (from === to) return undefined;
	const change: { from?: string; to?: string } = {};
	if (from !== undefined) change.from = from;
	if (to !== undefined) change.to = to;
	return Object.freeze(change);
}

/** A `recursive` flag change; validation admits only `true` or absence on either side. */
function flagChange(
	from: true | undefined,
	to: true | undefined,
): { readonly from?: true; readonly to?: true } | undefined {
	if (from === to) return undefined;
	return Object.freeze(from === true ? { from } : { to: true as const });
}

function sortedNames(names: Iterable<string>): readonly string[] {
	return Object.freeze([...names].sort());
}

function setDelta(
	from: readonly string[],
	to: readonly string[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
	const fromSet = new Set(from);
	const toSet = new Set(to);
	return {
		added: sortedNames(to.filter((name) => !fromSet.has(name))),
		removed: sortedNames(from.filter((name) => !toSet.has(name))),
	};
}

function diffResources(from: RolebookPolicy, to: RolebookPolicy): PolicyDiff["resources"] {
	const fromNames = new Set(Object.keys(from.resources));
	const toNames = new Set(Object.keys(to.resources));
	const changed: ResourceDefinitionChange[] = [];
	for (const resourceType of [...fromNames].filter((name) => toNames.has(name)).sort()) {
		const before = from.resources[resourceType];
		const after = to.resources[resourceType];
		if (!before || !after) continue;
		const actions = setDelta(before.actions, after.actions);
		const parent = labelChange(before.parent, after.parent);
		const recursive = flagChange(before.recursive, after.recursive);
		if (actions.added.length === 0 && actions.removed.length === 0 && !parent && !recursive)
			continue;
		const change: ResourceDefinitionChange = {
			resourceType,
			actionsAdded: actions.added,
			actionsRemoved: actions.removed,
			...(parent ? { parent } : {}),
			...(recursive ? { recursive } : {}),
		};
		changed.push(Object.freeze(change));
	}
	return Object.freeze({
		added: sortedNames([...toNames].filter((name) => !fromNames.has(name))),
		removed: sortedNames([...fromNames].filter((name) => !toNames.has(name))),
		changed: Object.freeze(changed),
	});
}

function ruleKey(rule: PolicyRule): string {
	return canonicalValueJson(rule);
}

/** Each rule's canonical key by position, and how often each key occurs. */
function keyRules(rules: readonly PolicyRule[]): {
	readonly keys: readonly string[];
	readonly counts: Map<string, number>;
} {
	const keys: string[] = [];
	const counts = new Map<string, number>();
	for (const rule of rules) {
		const key = ruleKey(rule);
		keys.push(key);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return { keys, counts };
}

/** The rules left over once each has used up one equal rule from `counts`, which this consumes. */
function unmatchedRules(
	rules: readonly PolicyRule[],
	keys: readonly string[],
	counts: Map<string, number>,
): readonly PolicyRule[] {
	return Object.freeze(
		rules.filter((_, index) => {
			const key = keys[index] as string;
			const remaining = counts.get(key) ?? 0;
			if (remaining === 0) return true;
			counts.set(key, remaining - 1);
			return false;
		}),
	);
}

/** `reordered` is always false without `checkOrder`. */
function multisetDelta(
	from: readonly PolicyRule[],
	to: readonly PolicyRule[],
	checkOrder: boolean,
): {
	readonly added: readonly PolicyRule[];
	readonly removed: readonly PolicyRule[];
	readonly reordered: boolean;
} {
	const { keys: fromKeys, counts: fromCounts } = keyRules(from);
	const { keys: toKeys, counts: toCounts } = keyRules(to);
	const added = unmatchedRules(to, toKeys, fromCounts);
	const removed = unmatchedRules(from, fromKeys, toCounts);
	const reordered =
		checkOrder &&
		added.length === 0 &&
		removed.length === 0 &&
		fromKeys.some((key, index) => key !== toKeys[index]);
	return { added, removed, reordered };
}

function effectRule(rule: CompiledRule): PolicyRule {
	const mapped: {
		effect: "allow" | "deny";
		permission: string;
		where?: PolicyCondition;
		fields?: readonly string[];
	} = { effect: rule.effect, permission: rule.permission };
	if (rule.where !== undefined) mapped.where = rule.where;
	if (rule.fields !== undefined) mapped.fields = rule.fields;
	return Object.freeze(mapped);
}

function effectiveOf(
	compiled: ReadonlyMap<string, readonly CompiledRule[]>,
	role: string,
): readonly PolicyRule[] {
	return (compiled.get(role) ?? []).map(effectRule);
}

function inheritsOf(
	role: { readonly inherits?: readonly string[] } | undefined,
): readonly string[] {
	return role?.inherits ?? [];
}

function rulesOf(
	role: { readonly rules: readonly PolicyRule[] } | undefined,
): readonly PolicyRule[] {
	return role?.rules ?? [];
}

function diffRoles(
	from: RolebookPolicy,
	to: RolebookPolicy,
	compiledFrom: ReadonlyMap<string, readonly CompiledRule[]>,
	compiledTo: ReadonlyMap<string, readonly CompiledRule[]>,
): PolicyDiff["roles"] {
	const fromNames = new Set(Object.keys(from.roles));
	const toNames = new Set(Object.keys(to.roles));
	const changed: RoleDefinitionChange[] = [];
	for (const role of [...fromNames].filter((name) => toNames.has(name)).sort()) {
		const before = from.roles[role];
		const after = to.roles[role];
		const scope =
			before && after && before.scope !== after.scope
				? Object.freeze({ from: before.scope, to: after.scope })
				: undefined;
		const inherits = setDelta(inheritsOf(before), inheritsOf(after));
		const direct = multisetDelta(rulesOf(before), rulesOf(after), true);
		const effective = multisetDelta(
			effectiveOf(compiledFrom, role),
			effectiveOf(compiledTo, role),
			false,
		);
		const touched =
			scope !== undefined ||
			inherits.added.length > 0 ||
			inherits.removed.length > 0 ||
			direct.added.length > 0 ||
			direct.removed.length > 0 ||
			direct.reordered ||
			effective.added.length > 0 ||
			effective.removed.length > 0;
		if (!touched) continue;
		const change: RoleDefinitionChange = {
			role,
			inheritsAdded: inherits.added,
			inheritsRemoved: inherits.removed,
			rulesAdded: direct.added,
			rulesRemoved: direct.removed,
			rulesReordered: direct.reordered,
			effectiveRulesAdded: effective.added,
			effectiveRulesRemoved: effective.removed,
		};
		changed.push(Object.freeze(scope ? { ...change, scope } : change));
	}
	return Object.freeze({
		added: sortedNames([...toNames].filter((name) => !fromNames.has(name))),
		removed: sortedNames([...fromNames].filter((name) => !toNames.has(name))),
		changed: Object.freeze(changed),
	});
}
