import { compilePolicy, type Diagnostic, type FactSchema } from "../src/authoring";
import { pointer } from "../src/internal/authoring-diagnostics";
import {
	type NormalizedDeclaration,
	resolveEffectiveFacts,
} from "../src/internal/authoring-schema";
import { factReference } from "../src/internal/input";
import type { PolicyCondition, RolebookPolicy, ValueOperator } from "../src/types";

/**
 * One side of one comparison leaf that reads a fact declared with `required: false`. `pointer` is
 * the leaf's RFC 6901 JSON Pointer in the policy and `side` says which operand reads `fact`.
 *
 * `guarded` means only that the leaf's own `all` also tests the fact's presence. A present `null`
 * passes `exists`, so it says nothing about the fact's type or about the rule's outcome.
 */
export type OptionalFactFinding = {
	readonly role: string;
	readonly ruleIndex: number;
	readonly permission: string;
	readonly effect: "allow" | "deny";
	readonly pointer: string;
	readonly fact: string;
	readonly operator: string;
	readonly side: "left" | "right";
	readonly status: "unguarded" | "guarded" | "unassessed";
	readonly guardOrder?: "guard-first" | "comparison-first";
};

export type OptionalFactReport = {
	readonly ok: boolean;
	readonly diagnostics: readonly Diagnostic[];
	readonly truncated: boolean;
	readonly findings: readonly OptionalFactFinding[];
	readonly counts: {
		readonly unguarded: number;
		readonly guarded: number;
		readonly unassessed: number;
	};
};

type Rule = RolebookPolicy["roles"][string]["rules"][number];
type RuleSite = Pick<OptionalFactFinding, "role" | "ruleIndex" | "permission" | "effect">;
type Facts = ReadonlyMap<string, NormalizedDeclaration>;
type Classification = Pick<OptionalFactFinding, "status" | "guardOrder">;

/** Where a node sits in its rule's `where` tree. */
interface Position {
	/** Whether every ancestor is an `all`. */
	readonly allOnly: boolean;
	/** The children of the immediate `all` parent, this node included; empty without one. */
	readonly siblings: readonly PolicyCondition[];
	/** This node's index in `siblings`. */
	readonly index: number;
	/** The children of every farther `all` ancestor. */
	readonly outer: readonly PolicyCondition[];
}

const ROOT: Position = { allOnly: true, siblings: [], index: 0, outer: [] };
const UNSUPPORTED: Position = { ...ROOT, allOnly: false };

/** Whether `node` is an `exists` leaf that holds exactly when `fact` is present. */
function guards(node: PolicyCondition, fact: string): boolean {
	return "fact" in node && node.operator === "exists" && node.fact === fact && node.value !== false;
}

/** Return the forced truth value when `fact` is absent, or `undefined` if absence does not fix it. */
function absentValue(node: PolicyCondition, fact: string): boolean | undefined {
	if ("all" in node) {
		let allTrue = true;
		for (const child of node.all) {
			const value = absentValue(child, fact);
			if (value === false) return false;
			if (value !== true) allTrue = false;
		}
		return allTrue ? true : undefined;
	}
	if ("any" in node) {
		let allFalse = true;
		for (const child of node.any) {
			const value = absentValue(child, fact);
			if (value === true) return true;
			if (value !== false) allFalse = false;
		}
		return allFalse ? false : undefined;
	}
	if ("none" in node) {
		let allFalse = true;
		for (const child of node.none) {
			const value = absentValue(child, fact);
			if (value === true) return false;
			if (value !== false) allFalse = false;
		}
		return allFalse ? true : undefined;
	}
	if ("not" in node) {
		const value = absentValue(node.not, fact);
		return value === undefined ? undefined : !value;
	}
	return node.operator === "exists" && node.fact === fact ? node.value === false : undefined;
}

function classify(operator: ValueOperator, fact: string, position: Position): Classification {
	if (!position.allOnly || (operator !== "equals" && operator !== "notEquals"))
		return { status: "unassessed" };
	const guard = position.siblings.findIndex((node) => guards(node, fact));
	if (guard !== -1)
		return {
			status: "guarded",
			guardOrder: guard < position.index ? "guard-first" : "comparison-first",
		};
	const nestedGuard =
		position.siblings.some(
			(node, index) => index !== position.index && absentValue(node, fact) === false,
		) || position.outer.some((node) => absentValue(node, fact) === false);
	return { status: nestedGuard ? "unassessed" : "unguarded" };
}

/** Collect one rule's findings depth first, in declaration order, left side before right. */
function collectRule(
	where: PolicyCondition,
	site: RuleSite,
	facts: Facts,
	findings: OptionalFactFinding[],
): void {
	const visit = (
		node: PolicyCondition,
		at: readonly (string | number)[],
		position: Position,
	): void => {
		if ("all" in node) {
			const outer = position.allOnly
				? [...position.outer, ...position.siblings.filter((_, i) => i !== position.index)]
				: [];
			node.all.forEach((child, index) =>
				visit(
					child,
					[...at, "all", index],
					position.allOnly ? { allOnly: true, siblings: node.all, index, outer } : UNSUPPORTED,
				),
			);
			return;
		}
		if ("any" in node)
			return node.any.forEach((child, index) => visit(child, [...at, "any", index], UNSUPPORTED));
		if ("none" in node)
			return node.none.forEach((child, index) => visit(child, [...at, "none", index], UNSUPPORTED));
		if ("not" in node) return visit(node.not, [...at, "not"], UNSUPPORTED);
		if (node.operator === "exists") return;
		const { operator } = node;
		const side = (name: OptionalFactFinding["side"], fact: string): void => {
			const declaration = facts.get(fact);
			// The reserved identities resolve as required, so this skips them too.
			if (declaration?.required) return;
			// `compile` already rejects an undeclared path; never call one unguarded regardless.
			const classification: Classification =
				declaration === undefined ? { status: "unassessed" } : classify(operator, fact, position);
			findings.push(
				Object.freeze({
					...site,
					pointer: pointer(at),
					fact,
					operator,
					side: name,
					...classification,
				}),
			);
		};
		side("left", node.fact);
		if (factReference(node.value)) side("right", node.value.fact);
	};
	visit(where, ["roles", site.role, "rules", site.ruleIndex, "where"], ROOT);
}

/**
 * Report every comparison side that reads an optional fact, and whether its own `all` tests that
 * fact's presence. Test-only evidence: it lives outside `src/`, so no package ships it. It neither
 * evaluates nor changes the policy. A rule is reported once, under the role declaring it. A
 * compile error returns the compile diagnostics unchanged and no findings. Never throws.
 *
 * A schema handle belongs to the module copy that made it, so a handle from the built package needs
 * that package's `compilePolicy` as `compile`.
 */
export function collectOptionalFactReport(
	policy: unknown,
	schema: FactSchema,
	compile: typeof compilePolicy = compilePolicy,
): OptionalFactReport {
	const result = compile(policy, schema);
	const findings: OptionalFactFinding[] = [];
	const counts = { unguarded: 0, guarded: 0, unassessed: 0 };
	if (result.ok) {
		const scopes = new Map<string, Facts>();
		const scope = (permission: string): Facts => {
			let facts = scopes.get(permission);
			if (facts === undefined) {
				const [resourceType, action] = permission.split(":") as [string, string];
				facts = resolveEffectiveFacts(schema, resourceType, action);
				scopes.set(permission, facts);
			}
			return facts;
		};
		const roles = result.policy.roles as Readonly<
			Record<string, { readonly rules: readonly Rule[] }>
		>;
		for (const role of Object.keys(roles).sort())
			(roles[role] as { readonly rules: readonly Rule[] }).rules.forEach((rule, ruleIndex) => {
				const { permission, effect, where } = rule;
				if (where === undefined) return;
				collectRule(where, { role, ruleIndex, permission, effect }, scope(permission), findings);
			});
		for (const { status } of findings) counts[status]++;
	}
	return Object.freeze({
		ok: result.ok,
		diagnostics: result.diagnostics,
		truncated: result.truncated,
		findings: Object.freeze(findings),
		counts: Object.freeze(counts),
	});
}
