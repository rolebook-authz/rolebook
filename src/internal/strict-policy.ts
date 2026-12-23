import type { Diagnostic, FactSchema, FactType } from "../authoring.js";
import type {
	AuthorizationDecision,
	AuthorizationRequest,
	BindInput,
	PolicyCondition,
	RolebookPolicy,
	TrustedResource,
} from "../types.js";
import { analyze } from "./authoring-analysis.js";
import { createCollector, type DiagnosticResult, pointer } from "./authoring-diagnostics.js";
import { validateCaptured } from "./authoring-facts.js";
import {
	isValidIsoDate,
	type NormalizedDeclaration,
	resolveEffectiveFacts,
} from "./authoring-schema.js";
import { factReference } from "./input.js";
import { type CompiledPolicy, compilePolicy } from "./policy.js";
import { evaluateOneShotPoint } from "./runtime.js";

/** A strict check that stopped before any rule ran. It is not a decision and carries none. */
interface StrictRefusal {
	readonly kind: "refused";
	readonly code: "FACTS_INVALID" | "INTERNAL_ERROR";
}

/** What a strict point check answers: the unchanged decision, or a refusal to evaluate rules. */
export type StrictPoint =
	| { readonly kind: "decision"; readonly decision: AuthorizationDecision }
	| StrictRefusal;

/** Judges the captured facts of one request whose binding, target and assignments are valid. */
export type StrictFactValidator = (candidate: {
	readonly input: Readonly<BindInput>;
	readonly resource: TrustedResource;
	readonly resourceType: string;
	readonly action: string;
}) => "FACTS_INVALID" | undefined;

/**
 * Ask the validator once. Only `undefined` lets the rules run: a throw or any other unexpected
 * answer is an internal error, never a pass.
 */
function refuseFacts(
	validator: StrictFactValidator,
	candidate: Parameters<StrictFactValidator>[0],
): StrictRefusal | undefined {
	let verdict: unknown;
	try {
		verdict = validator(candidate);
	} catch {
		return Object.freeze({ kind: "refused", code: "INTERNAL_ERROR" });
	}
	if (verdict === undefined) return undefined;
	return Object.freeze({
		kind: "refused",
		code: verdict === "FACTS_INVALID" ? verdict : "INTERNAL_ERROR",
	});
}

/**
 * A one-shot point check that runs `validator` before any rule and otherwise answers with the
 * decision `check` gives for the same request, captured once in the same way. It offers no
 * binding, explanation or enforcement, and no decision observer or reporter sees it. Applications
 * reach it only through `compileStrictPoint`, which supplies the schema's own validator.
 */
export function createStrictPointAuthorizer(
	compiled: CompiledPolicy,
	validator: StrictFactValidator,
): { readonly check: (request: AuthorizationRequest) => StrictPoint } {
	return Object.freeze({
		check: (request: AuthorizationRequest): StrictPoint => {
			let refusal: StrictRefusal | undefined;
			const decision = evaluateOneShotPoint(compiled, request, (candidate) => {
				refusal = refuseFacts(validator, candidate);
				return refusal === undefined;
			});
			if (decision === undefined)
				return refusal ?? Object.freeze({ kind: "refused", code: "INTERNAL_ERROR" });
			return Object.freeze({ kind: "decision", decision });
		},
	});
}

/** A policy bound to its fact schema, or the diagnostics that say why it was not. */
export type StrictCompile =
	| {
			readonly ok: true;
			readonly authorizer: { readonly check: (request: AuthorizationRequest) => StrictPoint };
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  }
	| {
			readonly ok: false;
			readonly diagnostics: readonly Diagnostic[];
			readonly truncated: boolean;
	  };

type Leaf = Extract<PolicyCondition, { readonly fact: string }>;
type Path = readonly (string | number)[];
type Declarations = ReadonlyMap<string, NormalizedDeclaration>;

/**
 * Whether some value can satisfy both sides of an operator. `unresolved` means this check has no
 * say: an operand is undeclared, or the ordinary analysis already covers its form.
 */
type Overlap = "possible" | "disjoint" | "unresolved";

/** The type a refinement narrows, or the type itself. */
function base(type: FactType): FactType {
	if (type === "integer") return "number";
	return type === "iso-date" ? "string" : type;
}

/** Whether two declared types share a value. Any two array types share the empty array. */
function typesOverlap(left: FactType, right: FactType): boolean {
	if (left === "json" || right === "json") return true;
	if (typeof left === "object" || typeof right === "object") return typeof left === typeof right;
	return base(left) === base(right);
}

/** Whether a policy literal is a value of a declared type, refinements included. */
function literalFits(value: unknown, type: FactType): boolean {
	if (typeof type === "object")
		return Array.isArray(value) && value.every((element) => literalFits(element, type.array));
	switch (type) {
		case "json":
			return true;
		case "null":
			return value === null;
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		case "integer":
			return Number.isSafeInteger(value);
		case "iso-date":
			return typeof value === "string" && isValidIsoDate(value);
		default:
			return typeof value === type;
	}
}

function overlapWhen(possible: boolean): Overlap {
	return possible ? "possible" : "disjoint";
}

/** Compare both sides of an equality or membership leaf over every declared alternative. */
function operandOverlap(node: Leaf, facts: Declarations): Overlap {
	const { operator, value } = node;
	const membership = operator === "oneOf" || operator === "noneOf";
	if (!membership && operator !== "equals" && operator !== "notEquals") return "unresolved";
	const left = facts.get(node.fact)?.types;
	if (left === undefined) return "unresolved";
	const fits = (literal: unknown) => left.some((type) => literalFits(literal, type));
	if (factReference(value)) {
		// The ordinary analysis already judges a membership list read from a fact.
		const right = membership ? undefined : facts.get(value.fact)?.types;
		if (right === undefined) return "unresolved";
		return overlapWhen(left.some((type) => right.some((other) => typesOverlap(type, other))));
	}
	// Core admits only a non-empty literal array here, so an empty one never reaches this check.
	return overlapWhen(membership ? (value as readonly unknown[]).some(fits) : fits(value));
}

/** Visit every leaf depth first, in declaration order, as the ordinary analysis does. */
function visitLeaves(node: PolicyCondition, at: Path, visit: (leaf: Leaf, at: Path) => void): void {
	const children = (nodes: readonly PolicyCondition[], key: string) => {
		for (const [index, child] of nodes.entries()) visitLeaves(child, [...at, key, index], visit);
	};
	if ("all" in node) children(node.all, "all");
	else if ("any" in node) children(node.any, "any");
	else if ("none" in node) children(node.none, "none");
	else if ("not" in node) visitLeaves(node.not, [...at, "not"], visit);
	else visit(node, at);
}

/**
 * The ordinary diagnostics in order, then one error per comparison whose sides share no value, by
 * sorted role, rule and depth-first position, all under the one diagnostic cap.
 */
function withDisjointOperands(
	legacy: DiagnosticResult,
	policy: RolebookPolicy,
	schema: FactSchema,
): DiagnosticResult {
	const collector = createCollector();
	for (const entry of legacy.diagnostics) collector.add(entry.code, entry.pointer);
	const scopes = new Map<string, Declarations>();
	// A wildcard permission resolves only the resource's facts, as in the ordinary analysis.
	const scope = (permission: string): Declarations => {
		let facts = scopes.get(permission);
		if (facts === undefined) {
			const [resourceType, action] = permission.split(":") as [string, string];
			facts = resolveEffectiveFacts(schema, resourceType, action);
			scopes.set(permission, facts);
		}
		return facts;
	};
	for (const role of Object.keys(policy.roles).sort()) {
		const { rules } = policy.roles[role] as RolebookPolicy["roles"][string];
		for (const [index, rule] of rules.entries()) {
			if (rule.where === undefined) continue;
			const facts = scope(rule.permission);
			visitLeaves(rule.where, ["roles", role, "rules", index, "where"], (leaf, at) => {
				if (operandOverlap(leaf, facts) === "disjoint")
					collector.add("INCOMPATIBLE_OPERANDS", pointer([...at, "operator"]));
			});
		}
	}
	const { ok, diagnostics, truncated } = collector.result();
	// An ordinary error or omission past the cap is not in `legacy.diagnostics`, so keep its flags.
	return {
		ok: legacy.ok && ok,
		diagnostics,
		truncated: legacy.truncated || truncated,
	};
}

/** Validate one request's captured facts, rebuilding Core's fact roots with the identity last. */
function factValidator(schema: FactSchema): StrictFactValidator {
	return ({ input, resource, resourceType, action }) => {
		const { subject, context } = input;
		const roots = Object.assign(Object.create(null) as Record<string, unknown>, {
			subject: Object.assign(Object.create(null) as Record<string, unknown>, subject.attributes, {
				type: subject.type,
				id: subject.id,
			}),
			resource: Object.assign(Object.create(null) as Record<string, unknown>, resource.attributes, {
				type: resource.ref.type,
				id: resource.ref.id,
			}),
			...(context === undefined ? {} : { context }),
		}) as Parameters<typeof validateCaptured>[1];
		return validateCaptured(schema, roots, resourceType, action).ok ? undefined : "FACTS_INVALID";
	};
}

/**
 * Bind a policy to a fact schema so that every point check validates the declared facts in scope
 * before any rule runs. Beyond the ordinary analysis it rejects an equality or literal membership
 * test whose sides can never share a value. `compileStrictPoint` in `@rolebook/core/authoring` is
 * its public entry. Never throws.
 */
export function compileStrictPolicy(input: unknown, schema: FactSchema): StrictCompile {
	const { result: legacy, policy } = analyze(input, schema);
	const result = policy === undefined ? legacy : withDisjointOperands(legacy, policy, schema);
	const { diagnostics, truncated } = result;
	if (policy === undefined || !result.ok)
		return Object.freeze({ ok: false, diagnostics, truncated });
	return Object.freeze({
		ok: true,
		authorizer: createStrictPointAuthorizer(compilePolicy(policy), factValidator(schema)),
		diagnostics,
		truncated,
	});
}
