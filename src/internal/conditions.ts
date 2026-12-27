import type {
	BindInput,
	ConditionTraceLogical,
	ConditionTraceNode,
	ConditionTraceReasonCode,
	FactPath,
	PolicyCondition,
	TrustedResource,
	ValueOperator,
} from "../types.js";
import {
	factPath,
	factReference,
	fail,
	hasOwn,
	MAX,
	type Plain,
	plain,
	safeKey,
	snapshot,
} from "./input.js";

export type ConditionResult = true | false | "unknown";
export interface ConditionEvaluationCache {
	readonly containsAll: WeakMap<
		readonly unknown[],
		WeakMap<readonly unknown[], Exclude<ConditionResult, "unknown">>
	>;
	readonly immutableValues: WeakMap<object, boolean>;
}

export function createConditionEvaluationCache(): ConditionEvaluationCache {
	return { containsAll: new WeakMap(), immutableValues: new WeakMap() };
}

type LiteralConstraint = "nonEmptyArray" | "nonNegativeInteger" | "nonEmptyString" | "ordered";
interface ValueOperatorDefinition {
	readonly literalConstraint?: LiteralConstraint;
	readonly evaluate: (
		actual: unknown,
		expected: unknown,
		cache?: ConditionEvaluationCache,
	) => ConditionResult;
}

function equalValues(
	left: unknown,
	right: unknown,
	tracked?: Map<object, Set<object>>,
	depth = 0,
): boolean {
	if (left === right) return true;
	if (
		depth > MAX.depth ||
		left === null ||
		right === null ||
		typeof left !== "object" ||
		typeof right !== "object" ||
		Array.isArray(left) !== Array.isArray(right)
	)
		return false;
	// Only objects and arrays can form a cycle, so comparing scalars allocates nothing.
	const seen = tracked ?? new Map<object, Set<object>>();
	let paired = seen.get(left);
	if (paired?.has(right)) return false;
	if (!paired) {
		paired = new Set<object>();
		seen.set(left, paired);
	}
	paired.add(right);
	try {
		if (Array.isArray(left) && Array.isArray(right))
			return (
				left.length === right.length &&
				left.every((value, index) => equalValues(value, right[index], seen, depth + 1))
			);
		if (!plain(left) || !plain(right)) return false;
		const keys = Object.keys(left);
		return (
			keys.length === Object.keys(right).length &&
			keys.every((key) => hasOwn(right, key) && equalValues(left[key], right[key], seen, depth + 1))
		);
	} finally {
		paired.delete(right);
	}
}

function orderedResult(
	actual: unknown,
	expected: unknown,
	compare: (left: number | string, right: number | string) => boolean,
): ConditionResult {
	if (
		(typeof actual !== "number" && typeof actual !== "string") ||
		typeof actual !== typeof expected ||
		(typeof actual === "number" &&
			(!Number.isFinite(actual) || !Number.isFinite(expected as number)))
	)
		return "unknown";
	return compare(actual, expected as number | string);
}

/**
 * Produce a canonical key for values whose equality is structural. This mirrors
 * `equalValues`: object keys are order-independent, while array order matters.
 * Unknown object types intentionally fall back to the pairwise comparison.
 */
function structuralKey(value: unknown, seen?: Set<object>, depth = 0): string | undefined {
	if (value === null) return "null";
	switch (typeof value) {
		case "boolean":
			return value ? "boolean:true" : "boolean:false";
		case "number":
			return Number.isFinite(value) ? `number:${value}` : undefined;
		case "string":
			return `string:${JSON.stringify(value)}`;
		case "object":
			break;
		default:
			return undefined;
	}
	const chain = seen ?? new Set<object>();
	if (depth > MAX.depth || chain.has(value)) return undefined;
	chain.add(value);
	try {
		if (Array.isArray(value)) {
			const values: string[] = [];
			for (const item of value) {
				const key = structuralKey(item, chain, depth + 1);
				if (key === undefined) return undefined;
				values.push(key);
			}
			return `array:[${values.join(",")}]`;
		}
		if (!plain(value)) return undefined;
		const keys = Object.keys(value).sort();
		const entries: string[] = [];
		for (const key of keys) {
			const childKey = structuralKey(value[key], chain, depth + 1);
			if (childKey === undefined) return undefined;
			entries.push(`${JSON.stringify(key)}:${childKey}`);
		}
		return `object:{${entries.join(",")}}`;
	} finally {
		chain.delete(value);
	}
}

function immutableStructuralValue(
	value: unknown,
	cache: ConditionEvaluationCache,
	seen = new Set<object>(),
	depth = 0,
): boolean {
	if (value === null || typeof value === "boolean" || typeof value === "string") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object" || depth > MAX.depth) return false;
	if (cache.immutableValues.has(value)) return cache.immutableValues.get(value) ?? false;
	if (seen.has(value)) return false;
	seen.add(value);
	let immutable = false;
	try {
		if (!Object.isFrozen(value)) return false;
		const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
			PropertyKey,
			PropertyDescriptor
		>;
		if (Array.isArray(value)) {
			const lengthDescriptor = descriptors.length;
			const length = lengthDescriptor?.value;
			immutable =
				!!lengthDescriptor &&
				Object.hasOwn(lengthDescriptor, "value") &&
				typeof length === "number" &&
				Number.isSafeInteger(length) &&
				length >= 0 &&
				Reflect.ownKeys(descriptors).length === length + 1;
			for (let index = 0; immutable && index < length; index++) {
				const key = String(index);
				const descriptor = Object.hasOwn(descriptors, key) ? descriptors[key] : undefined;
				immutable =
					!!descriptor &&
					Object.hasOwn(descriptor, "value") &&
					descriptor.enumerable === true &&
					immutableStructuralValue(descriptor.value, cache, seen, depth + 1);
			}
		} else if (plain(value)) {
			immutable = Reflect.ownKeys(descriptors).every((key) => {
				const descriptor = descriptors[key];
				return (
					typeof key === "string" &&
					safeKey(key) &&
					!!descriptor &&
					Object.hasOwn(descriptor, "value") &&
					descriptor.enumerable === true &&
					immutableStructuralValue(descriptor.value, cache, seen, depth + 1)
				);
			});
		}
	} catch {
		immutable = false;
	} finally {
		seen.delete(value);
		cache.immutableValues.set(value, immutable);
	}
	return immutable;
}

function containsAll(
	actual: readonly unknown[],
	expected: readonly unknown[],
	cache?: ConditionEvaluationCache,
): ConditionResult {
	if (expected.length === 0) return "unknown";
	// Runtime authorizers snapshot both operands before evaluating conditions. Direct
	// internal callers may not, so reuse a result only for recursively immutable,
	// descriptor-safe values in the structural equality domain.
	const reusableCache =
		cache && immutableStructuralValue(actual, cache) && immutableStructuralValue(expected, cache)
			? cache
			: undefined;
	const cached = reusableCache?.containsAll.get(actual)?.get(expected);
	if (cached !== undefined) return cached;
	const complete = (result: Exclude<ConditionResult, "unknown">): ConditionResult => {
		if (!reusableCache) return result;
		let expectedResults = reusableCache.containsAll.get(actual);
		if (!expectedResults) {
			expectedResults = new WeakMap();
			reusableCache.containsAll.set(actual, expectedResults);
		}
		expectedResults.set(expected, result);
		return result;
	};
	const actualKeys = new Set<string>();
	for (const item of actual) {
		const key = structuralKey(item);
		if (key === undefined)
			return complete(
				expected.every((expectedItem) =>
					actual.some((actualItem) => equalValues(expectedItem, actualItem)),
				),
			);
		actualKeys.add(key);
	}
	for (const item of expected) {
		const key = structuralKey(item);
		if (key === undefined)
			return complete(
				expected.every((expectedItem) =>
					actual.some((actualItem) => equalValues(expectedItem, actualItem)),
				),
			);
		if (!actualKeys.has(key)) return complete(false);
	}
	return complete(true);
}

const VALUE_OPERATOR_DEFINITIONS: Record<ValueOperator, ValueOperatorDefinition> = {
	equals: { evaluate: (actual, expected) => equalValues(actual, expected) },
	notEquals: { evaluate: (actual, expected) => !equalValues(actual, expected) },
	oneOf: {
		literalConstraint: "nonEmptyArray",
		evaluate: (actual, expected) =>
			Array.isArray(expected) && expected.length > 0
				? expected.some((item) => equalValues(actual, item))
				: "unknown",
	},
	noneOf: {
		literalConstraint: "nonEmptyArray",
		evaluate: (actual, expected) =>
			Array.isArray(expected) && expected.length > 0
				? !expected.some((item) => equalValues(actual, item))
				: "unknown",
	},
	contains: {
		evaluate: (actual, expected) =>
			Array.isArray(actual)
				? actual.some((item) => equalValues(item, expected))
				: typeof actual === "string" && typeof expected === "string"
					? expected.length > 0
						? actual.includes(expected)
						: "unknown"
					: "unknown",
	},
	containsAll: {
		literalConstraint: "nonEmptyArray",
		evaluate: (actual, expected, cache) =>
			Array.isArray(actual) && Array.isArray(expected) && expected.length > 0
				? containsAll(actual, expected, cache)
				: "unknown",
	},
	sizeEquals: {
		literalConstraint: "nonNegativeInteger",
		evaluate: (actual, expected) =>
			(Array.isArray(actual) || typeof actual === "string") &&
			typeof expected === "number" &&
			Number.isInteger(expected) &&
			expected >= 0
				? actual.length === expected
				: "unknown",
	},
	startsWith: {
		literalConstraint: "nonEmptyString",
		evaluate: (actual, expected) =>
			typeof actual === "string" && typeof expected === "string" && expected.length > 0
				? actual.startsWith(expected)
				: "unknown",
	},
	endsWith: {
		literalConstraint: "nonEmptyString",
		evaluate: (actual, expected) =>
			typeof actual === "string" && typeof expected === "string" && expected.length > 0
				? actual.endsWith(expected)
				: "unknown",
	},
	lessThan: {
		literalConstraint: "ordered",
		evaluate: (actual, expected) => orderedResult(actual, expected, (left, right) => left < right),
	},
	lessThanOrEqual: {
		literalConstraint: "ordered",
		evaluate: (actual, expected) => orderedResult(actual, expected, (left, right) => left <= right),
	},
	greaterThan: {
		literalConstraint: "ordered",
		evaluate: (actual, expected) => orderedResult(actual, expected, (left, right) => left > right),
	},
	greaterThanOrEqual: {
		literalConstraint: "ordered",
		evaluate: (actual, expected) => orderedResult(actual, expected, (left, right) => left >= right),
	},
};

function valueOperator(value: unknown): value is ValueOperator {
	return typeof value === "string" && hasOwn(VALUE_OPERATOR_DEFINITIONS, value);
}

/** Where the condition being validated sits: its rule, plus the current node's trace path. */
interface ConditionSite {
	readonly role: string;
	readonly rule: number;
	readonly path: string;
}

function failCondition(message: string, site: ConditionSite): never {
	fail(message, "MALFORMED_CONDITION", { role: site.role, rule: site.rule, condition: site.path });
}

/**
 * Whether a literal operand contains an object with an own `fact` key at any depth. A fact
 * reference is resolved only when it is the whole operand, so such an object inside a literal would
 * be compared as data. That is never what a policy author means: it is a mistyped or misplaced
 * reference, and a deny compared against it silently never matches.
 */
function literalHasFactKey(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(literalHasFactKey);
	if (!plain(value)) return false;
	return hasOwn(value, "fact") || Object.values(value).some(literalHasFactKey);
}

/** Enforce an operator's literal operand shape; a fact reference is checked once it resolves. */
function validateLiteralOperand(
	operator: ValueOperator,
	operand: unknown,
	site: ConditionSite,
): void {
	if (factReference(operand)) return;
	if (literalHasFactKey(operand))
		failCondition('condition operand has a "fact" key but is not a valid fact reference', site);
	const literalConstraint = VALUE_OPERATOR_DEFINITIONS[operator].literalConstraint;
	if (literalConstraint === "nonEmptyArray" && (!Array.isArray(operand) || operand.length === 0))
		failCondition("condition operator requires a non-empty literal array", site);
	if (
		literalConstraint === "nonNegativeInteger" &&
		(typeof operand !== "number" || !Number.isInteger(operand) || operand < 0)
	)
		failCondition("sizeEquals requires a non-negative integer", site);
	if (
		literalConstraint === "nonEmptyString" &&
		(typeof operand !== "string" || operand.length === 0)
	)
		failCondition("string operators require a non-empty string or fact reference", site);
	if (literalConstraint === "ordered" && typeof operand !== "number" && typeof operand !== "string")
		failCondition("ordering operators require a number, string, or fact reference", site);
}

/** Validate a `fact` / `operator` / `value` leaf, given the node's own keys. */
function validateLeafCondition(value: Plain, keys: readonly string[], site: ConditionSite): void {
	if (
		!hasOwn(value, "fact") ||
		!hasOwn(value, "operator") ||
		keys.some(
			(candidate) => candidate !== "fact" && candidate !== "operator" && candidate !== "value",
		) ||
		!factPath(value.fact)
	)
		failCondition("condition fact is malformed", site);
	if (value.operator === "exists") {
		if (hasOwn(value, "value") && typeof value.value !== "boolean")
			failCondition("exists condition is malformed", site);
		registerLeafPlan(value);
		return;
	}
	if (!hasOwn(value, "value") || !valueOperator(value.operator))
		failCondition("condition operator is malformed", site);
	let operand: unknown;
	try {
		operand = snapshot(value.value);
	} catch (error) {
		failCondition(error instanceof Error ? error.message : "condition value is malformed", site);
	}
	validateLiteralOperand(value.operator, operand, site);
	registerLeafPlan(value);
}

function validateConditionNode(
	value: unknown,
	site: ConditionSite,
	depth: number,
	count: { value: number },
): asserts value is PolicyCondition {
	if (++count.value > MAX.conditionNodes || depth > MAX.depth || !plain(value))
		failCondition("condition is malformed", site);
	const keys = Object.keys(value);
	const key = keys[0];
	if (keys.length === 1 && key !== undefined && ["all", "any", "none"].includes(key)) {
		const children = value[key];
		if (!Array.isArray(children) || children.length === 0 || children.length > MAX.conditionNodes)
			failCondition("logical condition is malformed", site);
		for (let index = 0; index < children.length; index++)
			validateConditionNode(
				children[index],
				{ ...site, path: `${site.path}/${key}/${index}` },
				depth + 1,
				count,
			);
		return;
	}
	if (keys.length === 1 && key === "not") {
		validateConditionNode(value.not, { ...site, path: `${site.path}/not` }, depth + 1, count);
		return;
	}
	validateLeafCondition(value, keys, site);
}

/** Validate rule `rule` of `role`'s `where` condition; errors name that rule and the failing node. */
export function validateCondition(
	value: unknown,
	role: string,
	rule: number,
): asserts value is PolicyCondition {
	validateConditionNode(value, { role, rule, path: "/where" }, 0, { value: 0 });
}

interface FactLookup {
	readonly exists: boolean;
	readonly value: unknown;
}

/** A fact path split once into its root and its segments below that root. */
export interface FactPathParts {
	readonly fact: string;
	readonly root: string;
	readonly segments: readonly string[];
}

export function splitFact(fact: string): FactPathParts {
	const [root = "", ...segments] = fact.split(".");
	return { fact, root, segments };
}

type LeafCondition = Exclude<
	PolicyCondition,
	| { readonly all: readonly PolicyCondition[] }
	| { readonly any: readonly PolicyCondition[] }
	| { readonly none: readonly PolicyCondition[] }
	| { readonly not: PolicyCondition }
>;

/** A leaf's fact path, and its operand's when the operand is a fact reference, already split. */
interface LeafPlan {
	readonly fact: FactPathParts;
	readonly operand: FactPathParts | undefined;
}

/**
 * Plans for the leaves of compiled policies, keyed by the frozen leaf object itself. Compilation
 * registers each leaf it validates, so evaluation neither re-splits a path nor re-validates an
 * operand per check. A leaf without a plan (a direct internal caller's raw condition) is planned on
 * the fly by the same function, so the two cannot disagree.
 */
const leafPlans = new WeakMap<object, LeafPlan>();

function planLeaf(node: LeafCondition): LeafPlan {
	const fact = splitFact(node.fact);
	const plan = Object.create(null) as { fact: FactPathParts; operand: FactPathParts | undefined };
	plan.fact = fact;
	plan.operand =
		node.operator !== "exists" && factReference(node.value)
			? splitFact(node.value.fact)
			: undefined;
	return Object.freeze(plan);
}

function registerLeafPlan(node: Plain): void {
	// Only a frozen leaf can be keyed safely: its fact and operand cannot change after planning.
	if (Object.isFrozen(node)) leafPlans.set(node, planLeaf(node as unknown as LeafCondition));
}

function read(root: unknown, path: readonly string[]): FactLookup {
	let current = root;
	for (const segment of path) {
		if (!plain(current) || !hasOwn(current, segment)) return { exists: false, value: undefined };
		current = current[segment];
	}
	return { exists: true, value: current };
}

/** Resolves `subject.*`, `resource.*`, and `context.*` fact paths for one evaluation. */
export type FactReader = (path: FactPathParts) => FactLookup;

/**
 * Build a fact reader over one subject, resource, and context. The subject and resource fact roots
 * are built on first use and then reused, so an evaluation builds each at most once instead of once
 * per lookup. A reader is scoped to a single evaluation: the runtime makes one per check, over
 * frozen snapshots that cannot change while it is in use. The attribute bag is spread before the
 * reserved identity, so it can never replace `type` or `id`.
 */
export function createFactReader(input: BindInput, resource: TrustedResource): FactReader {
	let subjectFacts: Plain | undefined;
	let resourceFacts: Plain | undefined;
	const base = (root: string): unknown => {
		if (root === "subject") {
			subjectFacts ??= {
				...input.subject.attributes,
				type: input.subject.type,
				id: input.subject.id,
			};
			return subjectFacts;
		}
		if (root === "resource") {
			resourceFacts ??= { ...resource.attributes, type: resource.ref.type, id: resource.ref.id };
			return resourceFacts;
		}
		return Object.hasOwn(input, "context") ? input.context : undefined;
	};
	return (path) => read(base(path.root), path.segments);
}

/** One detailed-explanation capture. Absent on check, enforce, and rule-only explain. */
interface ConditionFrame {
	readonly budget: { remaining: number };
	readonly path: string;
	node?: ConditionTraceNode;
	truncated: boolean;
}

export interface CapturedCondition {
	readonly result: ConditionResult;
	readonly node?: ConditionTraceNode;
	readonly truncated: boolean;
}

/**
 * Evaluate `condition` once and retain its tree while `budget.remaining` allows. The budget is the
 * caller's, so one budget can be shared across several conditions. This is the same evaluator as
 * `evaluateCondition`: passing no frame from that function allocates no trace nodes.
 */
export function captureCondition(
	condition: PolicyCondition,
	facts: FactReader,
	cache: ConditionEvaluationCache | undefined,
	budget: { remaining: number },
): CapturedCondition {
	const frame: ConditionFrame = { budget, path: "/where", truncated: false };
	const result = evaluateCondition(condition, facts, cache, frame);
	return frame.node
		? { result, node: frame.node, truncated: frame.truncated }
		: { result, truncated: frame.truncated };
}

/** Reserve this node's record before its children. False means the budget is already spent. */
function reserveNode(frame: ConditionFrame): boolean {
	if (frame.budget.remaining <= 0) {
		frame.truncated = true;
		return false;
	}
	frame.budget.remaining -= 1;
	return true;
}

function childFrame(parent: ConditionFrame, operator: string, index?: number): ConditionFrame {
	return {
		budget: parent.budget,
		path:
			index === undefined ? `${parent.path}/${operator}` : `${parent.path}/${operator}/${index}`,
		truncated: false,
	};
}

function childOmitted(child: ConditionFrame): boolean {
	if (!child.node) return true;
	return child.truncated;
}

function finishLogical(
	frame: ConditionFrame,
	retained: boolean,
	operator: ConditionTraceLogical["operator"],
	result: ConditionResult,
	children: ConditionTraceNode[],
	skippedChildren: number,
	childrenTruncated: boolean,
): void {
	if (!retained) {
		frame.truncated = true;
		return;
	}
	frame.truncated = childrenTruncated;
	frame.node = Object.freeze({
		kind: "logical",
		path: frame.path,
		operator,
		result,
		children: Object.freeze(children),
		skippedChildren,
		childrenTruncated,
	});
}

function recordLeaf(
	frame: ConditionFrame | undefined,
	retained: boolean,
	node: LeafCondition,
	result: ConditionResult,
	reasonCode: ConditionTraceReasonCode,
	operand?: { readonly fact: FactPath; readonly evaluated: boolean },
): void {
	if (!frame) return;
	if (!retained) {
		frame.truncated = true;
		return;
	}
	const leaf = {
		kind: "leaf" as const,
		path: frame.path,
		operator: node.operator,
		fact: node.fact,
		result,
		reasonCode,
	};
	frame.node = Object.freeze(
		operand ? { ...leaf, operandFact: operand.fact, operandEvaluated: operand.evaluated } : leaf,
	);
	frame.truncated = false;
}

function evaluateLeaf(
	node: LeafCondition,
	facts: FactReader,
	cache?: ConditionEvaluationCache,
	frame?: ConditionFrame,
): ConditionResult {
	const retained = frame ? reserveNode(frame) : false;
	const plan = leafPlans.get(node) ?? planLeaf(node);
	const actual = facts(plan.fact);
	if (node.operator === "exists") {
		const result = actual.exists === (node.value ?? true);
		recordLeaf(frame, retained, node, result, result ? "SATISFIED" : "UNSATISFIED");
		return result;
	}
	const operandFact = plan.operand?.fact as FactPath | undefined;
	if (!actual.exists) {
		recordLeaf(
			frame,
			retained,
			node,
			"unknown",
			"MISSING_FACT",
			operandFact === undefined ? undefined : { fact: operandFact, evaluated: false },
		);
		return "unknown";
	}
	const expected = plan.operand ? facts(plan.operand) : { exists: true, value: node.value };
	if (!expected.exists) {
		recordLeaf(
			frame,
			retained,
			node,
			"unknown",
			"MISSING_OPERAND_FACT",
			operandFact === undefined ? undefined : { fact: operandFact, evaluated: true },
		);
		return "unknown";
	}
	const result = VALUE_OPERATOR_DEFINITIONS[node.operator].evaluate(
		actual.value,
		expected.value,
		cache,
	);
	recordLeaf(
		frame,
		retained,
		node,
		result,
		result === true ? "SATISFIED" : result === false ? "UNSATISFIED" : "UNSUPPORTED_OPERANDS",
		operandFact === undefined ? undefined : { fact: operandFact, evaluated: true },
	);
	return result;
}

type LogicalOperator = ConditionTraceLogical["operator"];

/**
 * Three-valued logic for each operator. `all` is false on any false child, `any` true on any true
 * child, and `none` false on any true child; each stops at that child. Otherwise any unknown child
 * makes the result unknown. `not` has one child and negates it, keeping unknown.
 */
function childStops(operator: LogicalOperator, result: ConditionResult): boolean {
	if (operator === "not") return false;
	return operator === "all" ? result === false : result === true;
}

function stoppedValue(operator: LogicalOperator): ConditionResult {
	return operator === "any";
}

function finishedValue(
	operator: LogicalOperator,
	unknown: boolean,
	last: ConditionResult,
): ConditionResult {
	if (unknown) return "unknown";
	if (operator === "not") return !last;
	return operator !== "any";
}

function evaluateLogical(
	operator: LogicalOperator,
	children: readonly PolicyCondition[],
	facts: FactReader,
	cache: ConditionEvaluationCache | undefined,
	frame: ConditionFrame | undefined,
): ConditionResult {
	const retained = frame ? reserveNode(frame) : false;
	const kept = retained ? ([] as ConditionTraceNode[]) : undefined;
	let childrenTruncated = false;
	let unknown = false;
	let last: ConditionResult = "unknown";
	for (let index = 0; index < children.length; index++) {
		const child = children[index] as PolicyCondition;
		const childRecord =
			frame && retained
				? childFrame(frame, operator, operator === "not" ? undefined : index)
				: undefined;
		last = evaluateCondition(child, facts, cache, childRecord);
		if (kept && childRecord) {
			if (childRecord.node) kept.push(childRecord.node);
			if (childOmitted(childRecord)) childrenTruncated = true;
		}
		if (childStops(operator, last)) {
			const logical = stoppedValue(operator);
			if (frame)
				finishLogical(
					frame,
					retained,
					operator,
					logical,
					kept ?? [],
					children.length - index - 1,
					childrenTruncated,
				);
			return logical;
		}
		if (last === "unknown") unknown = true;
	}
	const result = finishedValue(operator, unknown, last);
	if (frame) finishLogical(frame, retained, operator, result, kept ?? [], 0, childrenTruncated);
	return result;
}

/**
 * Evaluate a condition to true, false, or unknown. Every node reads facts through `facts`; the
 * runtime passes one reader for a whole check, so each fact root is built at most once per check.
 */
export function evaluateCondition(
	condition: PolicyCondition,
	facts: FactReader,
	cache?: ConditionEvaluationCache,
	frame?: ConditionFrame,
): ConditionResult {
	if ("all" in condition) return evaluateLogical("all", condition.all, facts, cache, frame);
	if ("any" in condition) return evaluateLogical("any", condition.any, facts, cache, frame);
	if ("none" in condition) return evaluateLogical("none", condition.none, facts, cache, frame);
	if ("not" in condition) return evaluateLogical("not", [condition.not], facts, cache, frame);
	return evaluateLeaf(condition, facts, cache, frame);
}
