// Derives the permission graph from the policy that Core evaluates. Nothing here decides access: the
// tests compare every answer of `effectOf` with Core, and the page shows live answers from Core.
import { type Check, checks, policy, type RoleId, roleIds } from "./policy";

export interface RuleEdge {
	readonly id: string;
	/** The role that declares the rule. */
	readonly role: RoleId;
	readonly check: Check;
	readonly effect: "allow" | "deny";
}
export interface InheritEdge {
	readonly from: RoleId;
	readonly to: RoleId;
}

interface PolicyRole {
	readonly inherits?: readonly RoleId[];
	readonly rules: readonly {
		readonly effect: "allow" | "deny";
		readonly permission: string;
		readonly fields?: readonly string[];
	}[];
}
const roleOf = (id: RoleId): PolicyRole => policy.roles[id];

export const inheritEdges: readonly InheritEdge[] = roleIds.flatMap((from) =>
	(roleOf(from).inherits ?? []).map((to) => ({ from, to })),
);

/** One edge for each check that a rule covers. A rule without fields covers every field. */
export const ruleEdges: readonly RuleEdge[] = roleIds.flatMap((role) =>
	roleOf(role).rules.flatMap((rule, index) =>
		checks
			.filter(
				({ permission, field }) =>
					permission === rule.permission &&
					(rule.fields === undefined || (field !== undefined && rule.fields.includes(field))),
			)
			.map((check) => ({
				id: `${role}-${index}-${check.id}`,
				role,
				check,
				effect: rule.effect,
			})),
	),
);

/** The role itself, then every role it inherits. */
export function closureOf(role: RoleId, seen: readonly RoleId[] = []): readonly RoleId[] {
	if (seen.includes(role)) return seen;
	return (roleOf(role).inherits ?? []).reduce<readonly RoleId[]>(
		(roles, parent) => closureOf(parent, roles),
		[...seen, role],
	);
}

export const edgesOf = (role: RoleId): readonly RuleEdge[] => {
	const roles = closureOf(role);
	return ruleEdges.filter((edge) => roles.includes(edge.role));
};

/** What the graph says about one role: a deny overrides an allow, and no rule means no access. */
export function effectOf(role: RoleId, check: Check): "allow" | "deny" | "none" {
	const effects = edgesOf(role)
		.filter((edge) => edge.check.id === check.id)
		.map(({ effect }) => effect);
	if (effects.includes("deny")) return "deny";
	return effects.includes("allow") ? "allow" : "none";
}
