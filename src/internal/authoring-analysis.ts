import type { FactSchema, FactType } from "../authoring.js";
import { definePolicy } from "../define.js";
import type { PolicyCondition, RolebookPolicy, ValueOperator } from "../types.js";
import {
	createCollector,
	type DiagnosticCollector,
	type DiagnosticResult,
	pointer,
	structuralFailure,
} from "./authoring-diagnostics.js";
import {
	isFactSchemaHandle,
	isValidIsoDate,
	type NormalizedDeclaration,
	resolveEffectiveFacts,
} from "./authoring-schema.js";
import { canonicalValueJson } from "./canonical.js";
import { factReference } from "./input.js";

/** The coarse JSON kinds Core distinguishes at runtime. */
type Kind = "string" | "number" | "boolean" | "null" | "object" | "array";
/** A refinement narrows a coarse kind to part of its values. */
type Refinement = "integer" | "iso-date";

/**
 * One declared type as the analysis sees it: its coarse runtime kind, the refinement of a scalar,
 * and the refinement of an array's elements.
 */
interface Atom {
	readonly kind: Kind;
	readonly refinement?: Refinement;
	readonly element?: Refinement;
}

const ALL_ATOMS: readonly Atom[] = (
	["string", "number", "boolean", "null", "object", "array"] as const
).map((kind) => ({ kind }));

function refinementOf(type: string): Refinement | undefined {
	return type === "integer" || type === "iso-date" ? type : undefined;
}

function coarse(type: string): Kind {
	if (type === "integer") return "number";
	if (type === "iso-date") return "string";
	return type as Kind;
}

function atomsOf(types: readonly FactType[]): readonly Atom[] {
	const atoms: Atom[] = [];
	for (const type of types) {
		if (type === "json") return ALL_ATOMS;
		if (typeof type === "string") {
			const refinement = refinementOf(type);
			atoms.push(refinement ? { kind: coarse(type), refinement } : { kind: coarse(type) });
		} else {
			const element = refinementOf(type.array);
			atoms.push(element ? { kind: "array", element } : { kind: "array" });
		}
	}
	return atoms;
}

/**
 * How one pair of operand types fares under an operator: `ok` always lies in the operator's type
 * domain, `conditional` lies in it only for values the schema cannot describe (a non-empty string
 * or array, a non-negative integer) or holds a literal outside a refinement's domain, and `never`
 * lies outside it.
 */
export type PairStatus = "ok" | "conditional" | "never";

interface Operand {
	readonly atoms: readonly Atom[];
	/** Whether the operand is a literal, already validated by Core; a fact reference is dynamic. */
	readonly literal: boolean;
	/** The literal value. */
	readonly value?: unknown;
}

function literalAtom(value: unknown): Atom {
	if (value === null) return { kind: "null" };
	if (Array.isArray(value)) return { kind: "array" };
	return { kind: typeof value as Exclude<Kind, "null" | "array"> };
}

/** Whether a literal value lies in a refinement's domain. Other kinds are not its concern. */
function inDomain(value: unknown, refinement: Refinement | undefined): boolean {
	if (refinement === "integer" && typeof value === "number") return Number.isSafeInteger(value);
	if (refinement === "iso-date" && typeof value === "string") return isValidIsoDate(value);
	return true;
}

/** A literal outside the left refinement's domain is unsupported; anything else is `ok`. */
function literalStatus(value: unknown, refinement: Refinement | undefined): PairStatus {
	return inDomain(value, refinement) ? "ok" : "conditional";
}

/** Every element of a literal array must lie in the domain. */
function elementsStatus(value: unknown, refinement: Refinement | undefined): PairStatus {
	return (value as readonly unknown[]).every((element) => inDomain(element, refinement))
		? "ok"
		: "conditional";
}

/** A string fact reference is guaranteed non-empty only when it is an `iso-date`. */
function stringReference(right: Atom): PairStatus {
	return right.refinement === "iso-date" ? "ok" : "conditional";
}

function pairStatus(
	operator: ValueOperator,
	left: Atom,
	right: Atom,
	operand: Operand,
): PairStatus {
	switch (operator) {
		case "equals":
		case "notEquals":
			return operand.literal ? literalStatus(operand.value, left.refinement) : "ok";
		case "oneOf":
		case "noneOf":
			if (right.kind !== "array") return "never";
			return operand.literal ? elementsStatus(operand.value, left.refinement) : "conditional";
		case "contains":
			if (left.kind === "array")
				return operand.literal ? literalStatus(operand.value, left.element) : "ok";
			if (left.kind !== "string" || right.kind !== "string") return "never";
			if (operand.literal) return operand.value === "" ? "never" : "ok";
			return stringReference(right);
		case "containsAll":
			if (left.kind !== "array" || right.kind !== "array") return "never";
			return operand.literal ? elementsStatus(operand.value, left.element) : "conditional";
		case "sizeEquals":
			return (left.kind === "string" || left.kind === "array") && right.kind === "number"
				? operand.literal
					? "ok"
					: "conditional"
				: "never";
		case "startsWith":
		case "endsWith":
			if (left.kind !== "string" || right.kind !== "string") return "never";
			return operand.literal ? "ok" : stringReference(right);
		default:
			if (left.kind !== right.kind || (left.kind !== "number" && left.kind !== "string"))
				return "never";
			if (operand.literal) return literalStatus(operand.value, left.refinement);
			// An `iso-date` orders chronologically only against another `iso-date`.
			return left.kind === "string" && left.refinement !== right.refinement ? "conditional" : "ok";
	}
}

/** `undefined` when every pair is supported, otherwise the diagnostic code to report. */
function compatibility(
	operator: ValueOperator,
	left: readonly Atom[],
	operand: Operand,
): "INCOMPATIBLE_OPERANDS" | "POSSIBLY_UNSUPPORTED_OPERANDS" | undefined {
	let satisfiable = false;
	let partial = false;
	for (const leftAtom of left)
		for (const rightAtom of operand.atoms) {
			const status = pairStatus(operator, leftAtom, rightAtom, operand);
			if (status !== "never") satisfiable = true;
			if (status !== "ok") partial = true;
		}
	if (!satisfiable) return "INCOMPATIBLE_OPERANDS";
	return partial ? "POSSIBLY_UNSUPPORTED_OPERANDS" : undefined;
}

/** A literal operand kind an editor can offer. */
export type LiteralKind = Kind;
export const LITERAL_KINDS: readonly LiteralKind[] = [
	"string",
	"number",
	"boolean",
	"null",
	"object",
	"array",
];

/** Representative in-domain literal per JSON kind so refined types classify cleanly. */
const SAMPLE_LITERAL: Readonly<Record<LiteralKind, unknown>> = {
	string: "2026-01-01",
	number: 1,
	boolean: true,
	null: null,
	object: {},
	array: [],
};

/**
 * How a condition on a fact declared with `types` fares under `operator` against one well-typed
 * literal of `kind`, by the same rules `analyzePolicy` applies: `ok` reports nothing, `conditional`
 * reports `POSSIBLY_UNSUPPORTED_OPERANDS` and `never` reports `INCOMPATIBLE_OPERANDS`.
 */
export function literalSupport(
	operator: ValueOperator,
	types: readonly FactType[],
	kind: LiteralKind,
): PairStatus {
	const code = compatibility(operator, atomsOf(types), {
		atoms: [{ kind }],
		literal: true,
		value: SAMPLE_LITERAL[kind],
	});
	if (code === undefined) return "ok";
	return code === "INCOMPATIBLE_OPERANDS" ? "never" : "conditional";
}

/** The declared types of every fact path in scope, as analysis atoms. */
function factAtoms(
	facts: ReadonlyMap<string, NormalizedDeclaration>,
): ReadonlyMap<string, readonly Atom[]> {
	const known = new Map<string, readonly Atom[]>();
	for (const [path, declaration] of facts) known.set(path, atomsOf(declaration.types));
	return known;
}

type Leaf = Extract<PolicyCondition, { readonly fact: string }>;

class PolicyAnalyzer {
	/** The facts in scope for the rule being visited. */
	private known: ReadonlyMap<string, readonly Atom[]> = new Map();
	/** Effective facts per `resourceType:action` permission, resolved once each. */
	private readonly scopes = new Map<string, ReadonlyMap<string, readonly Atom[]>>();

	constructor(
		private readonly schema: FactSchema,
		private readonly collector: DiagnosticCollector,
	) {}

	/**
	 * The facts in scope for a rule's permission: a concrete action sees its action's facts, a
	 * wildcard sees only the resource's, so a fact the wildcard reads must hold for every action.
	 */
	private scope(permission: string): ReadonlyMap<string, readonly Atom[]> {
		let known = this.scopes.get(permission);
		if (known === undefined) {
			const [resourceType, action] = permission.split(":") as [string, string];
			known = factAtoms(resolveEffectiveFacts(this.schema, resourceType, action));
			this.scopes.set(permission, known);
		}
		return known;
	}

	role(role: string, rules: RolebookPolicy["roles"][string]["rules"]): void {
		const seen = new Set<string>();
		for (let index = 0; index < rules.length; index++) {
			const rule = rules[index] as (typeof rules)[number];
			const at = ["roles", role, "rules", index];
			const key = canonicalValueJson(rule);
			if (seen.has(key)) this.collector.add("DUPLICATE_RULE", pointer(at));
			seen.add(key);
			this.known = this.scope(rule.permission);
			if (rule.where !== undefined) this.condition(rule.where, [...at, "where"]);
		}
	}

	/** Visit every node in declaration order; runtime short circuits do not apply here. */
	private condition(node: PolicyCondition, at: readonly (string | number)[]): void {
		if ("all" in node) return this.children(node.all, [...at, "all"]);
		if ("any" in node) return this.children(node.any, [...at, "any"]);
		if ("none" in node) return this.children(node.none, [...at, "none"]);
		if ("not" in node) return this.condition(node.not, [...at, "not"]);
		this.leaf(node, at);
	}

	private children(nodes: readonly PolicyCondition[], at: readonly (string | number)[]): void {
		for (let index = 0; index < nodes.length; index++)
			this.condition(nodes[index] as PolicyCondition, [...at, index]);
	}

	private leaf(node: Leaf, at: readonly (string | number)[]): void {
		const left = this.known.get(node.fact);
		if (left === undefined) this.collector.add("UNKNOWN_FACT", pointer([...at, "fact"]));
		if (node.operator === "exists") return;
		let operand: Operand;
		if (factReference(node.value)) {
			const right = this.known.get(node.value.fact);
			if (right === undefined) {
				this.collector.add("UNKNOWN_FACT", pointer([...at, "value", "fact"]));
				return;
			}
			operand = { atoms: right, literal: false };
		} else operand = { atoms: [literalAtom(node.value)], literal: true, value: node.value };
		if (left === undefined) return;
		const code = compatibility(node.operator, left, operand);
		if (code !== undefined) this.collector.add(code, pointer([...at, "operator"]));
	}
}

export type PolicyAnalysisOutcome =
	| { readonly result: DiagnosticResult; readonly policy: RolebookPolicy }
	| { readonly result: DiagnosticResult; readonly policy?: undefined };

/**
 * Validate the policy with `definePolicy` exactly once and analyse only that frozen result. The
 * caller's input is never read again, so nothing it does after the call can bypass a diagnostic.
 */
export function analyze(input: unknown, schema: unknown): PolicyAnalysisOutcome {
	if (!isFactSchemaHandle(schema)) return { result: structuralFailure("INVALID_SCHEMA") };
	let policy: RolebookPolicy;
	try {
		policy = definePolicy(input as never) as RolebookPolicy;
	} catch {
		return { result: structuralFailure("INVALID_POLICY") };
	}
	const collector = createCollector();
	const analyzer = new PolicyAnalyzer(schema, collector);
	const roles = policy.roles as Readonly<Record<string, RolebookPolicy["roles"][string]>>;
	for (const role of Object.keys(roles).sort())
		analyzer.role(role, (roles[role] as RolebookPolicy["roles"][string]).rules);
	return { result: collector.result(), policy };
}
