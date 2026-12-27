/**
 * ROLEBOOK-72 committed mutation registry (R27-R30). Each mutation applies one or more exact,
 * unique source edits to a fresh isolated copy of Core's `src/` (paths under `src/`) or of the
 * strict decoder (`decoder.ts`), then runs the named vector assertions against that copy. A kill
 * counts only when every named assertion disagrees with its manifest expectation, so each listed
 * assertion is a witness that detects the change by itself; edits that do not apply, broken
 * imports, timeouts, crashes and internal faults are harness errors.
 *
 * `survives` entries are registered equivalent or non-independent mutants: their reason says why
 * no admitted input can observe them, and the harness requires that every named assertion agree.
 */
export interface SourceEdit {
	readonly file: string;
	readonly find: string;
	readonly replace: string;
}

export interface MutationDefinition {
	readonly id: string;
	readonly family: string;
	readonly edits: readonly SourceEdit[];
	readonly assertions: readonly string[];
	readonly expected: "killed" | "survives";
	readonly reason: string;
	/** For "operator result replaced by unknown": the value operator whose false result changes. */
	readonly operator?: string;
}

export const FALSE_AS_UNKNOWN = "operator result replaced by unknown";

const INPUT = "src/internal/input.ts";
const CONDITIONS = "src/internal/conditions.ts";
const RUNTIME = "src/internal/runtime.ts";
const DECODER = "decoder.ts";

function edit(file: string, find: string, replace: string): SourceEdit {
	return { file, find, replace };
}

function killed(
	id: string,
	family: string,
	edits: readonly SourceEdit[],
	assertions: readonly string[],
	reason: string,
): MutationDefinition {
	return { id, family, edits, assertions, expected: "killed", reason };
}

function survives(
	id: string,
	family: string,
	edits: readonly SourceEdit[],
	assertions: readonly string[],
	reason: string,
): MutationDefinition {
	return { id, family, edits, assertions, expected: "survives", reason };
}

/** A MAX entry changed to `value`; `find` is the entry exactly as written in input.ts. */
function limit(
	name: string,
	find: string,
	value: string,
	assertions: readonly string[],
	expected: "killed" | "survives",
	reason: string,
): MutationDefinition {
	const replace = find.replace(/: [0-9_]+,$/, `: ${value},`);
	const definition = { id: `max-${name}-${value.replace(/_/g, "")}`, family: "observable-limit" };
	return { ...definition, edits: [edit(INPUT, find, replace)], assertions, expected, reason };
}

/** A known false result of `operator` becomes unknown; witnesses are guarded denies of false probes. */
function falseAsUnknown(
	id: string,
	operator: string,
	edits: readonly SourceEdit[],
	assertions: readonly string[],
): MutationDefinition {
	const reason = `A known false ${operator} result would become unknown and trigger a guarded deny.`;
	return { ...killed(id, FALSE_AS_UNKNOWN, edits, assertions, reason), operator };
}

/** Append `|| "unknown"` to an exact result expression, so false becomes unknown. */
function orUnknown(file: string, expression: string): SourceEdit {
	return edit(file, expression, `${expression} || "unknown"`);
}

/** Remove one operator's literal constraint: invalid literals then compile (C6). */
function dropConstraint(operator: string, constraint: string, assertions: readonly string[]) {
	return killed(
		`literal-constraint-${operator.toLowerCase()}`,
		"literal constraint",
		[
			edit(
				CONDITIONS,
				`\t${operator}: {\n\t\tliteralConstraint: "${constraint}",\n`,
				`\t${operator}: {\n`,
			),
		],
		assertions,
		`Invalid ${operator} literals would compile instead of rejecting the policy.`,
	);
}

/** The compile-matrix vectors whose literal type `operator` rejects. */
function rejectedLiterals(operator: string, types: readonly string[]): string[] {
	return types.map((type) => `lt-${operator.toLowerCase()}-${type}`);
}

const NOT_ARRAY = ["null", "boolean", "number", "string", "object"];
const NOT_NUMBER = ["null", "boolean", "string", "array", "object"];
const NOT_STRING = ["null", "boolean", "number", "array", "object"];
const NOT_ORDERED = ["null", "boolean", "array", "object"];
const NOT_BOOLEAN = ["null", "number", "string", "array", "object"];
const ORDERED_RETURN = "return compare(actual, expected as number | string);";
const NORMALIZE_ZERO = edit(INPUT, "return Object.is(value, -0) ? 0 : value;", "return value;");
const SIGNED_EQUALITY = edit(
	CONDITIONS,
	"if (left === right) return true;",
	"if (Object.is(left, right)) return true;",
);
const NEGATIVE_ZERO_PROBES = [
	"op-eq-negative-zero-fact-ga",
	"op-eq-negative-zero-fact-gd",
	"op-eq-negative-zero-literal-ga",
	"op-lt-negative-zero-gd",
	"op-lte-negative-zero-ga",
	"c-negative-zero",
	"c-negative-zero-spellings",
];

export const MUTATIONS: readonly MutationDefinition[] = [
	killed(
		"deny-allow-precedence",
		"deny/allow precedence",
		[
			edit(
				RUNTIME,
				"const waiting: WaitingAllows[] = [];",
				'const waiting: WaitingAllows[] = [];\n\tconst allowed = findMatchingRule(collectApplicableRules(compiled, input, resource), "allow", target, conditions, new TraceCollector(undefined));\n\tif (allowed) return allowed;',
			),
		],
		["dp-deny-wins", "dp-deny-same-role"],
		"An allow that also matches now overrides a matching deny.",
	),
	killed(
		"unknown-as-allow",
		"unknown-as-allow",
		[
			edit(
				RUNTIME,
				'return result === true || (effect === "deny" && result === "unknown");',
				'return result === true || result === "unknown";',
			),
		],
		["op-eq-null-missing-ga", "lg-all-unknown-ga"],
		"An unknown condition would grant a guarded allow.",
	),
	killed(
		"code-point-ordering",
		"code-point versus code-unit ordering",
		[
			edit(
				CONDITIONS,
				ORDERED_RETURN,
				'return typeof actual === "string" ? compare(actual.codePointAt(0) ?? 0, String(expected).codePointAt(0) ?? 0) : compare(actual, expected as number | string);',
			),
		],
		["op-lt-code-unit-ga", "op-gt-code-unit-ga"],
		"U+1F600 sorts after U+FF5E by code point but before it by code unit.",
	),
	killed(
		"ordering-type-guard",
		"ordering type guard",
		[edit(CONDITIONS, "typeof actual !== typeof expected ||", "")],
		["op-lt-mixed-string-number-ga"],
		'Without the guard "1" < 2 coerces to true instead of unknown.',
	),
	killed(
		"array-equality-length",
		"object/array equality",
		[edit(CONDITIONS, "left.length === right.length &&", "")],
		["op-eq-array-length-ga", "op-eq-array-length-gd"],
		"[1] would equal [1, 2].",
	),
	killed(
		"object-equality-key-count",
		"object/array equality",
		[edit(CONDITIONS, "keys.length === Object.keys(right).length &&", "")],
		["op-eq-object-subset-ga", "op-eq-object-subset-gd"],
		"{a: 1} would equal {a: 1, b: 2}.",
	),
	killed(
		"array-equality-order-insensitive",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				"left.every((value, index) => equalValues(value, right[index], seen, depth + 1))",
				"left.every((value) => right.some((other) => equalValues(value, other, seen, depth + 1)))",
			),
		],
		["op-eq-array-order-ga", "op-eq-array-order-gd"],
		"[1, 2] would equal [2, 1]: array equality would ignore element order.",
	),
	killed(
		"object-equality-key-order-sensitive",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				"keys.every((key) => hasOwn(right, key) && equalValues(left[key], right[key], seen, depth + 1))",
				"keys.every((key, index) => Object.keys(right)[index] === key && equalValues(left[key], right[key], seen, depth + 1))",
			),
		],
		["op-eq-object-key-order-dynamic-ga", "op-eq-object-key-order-dynamic-gd"],
		"{b: 2, a: 1} would differ from {a: 1, b: 2}: object equality would depend on member order.",
	),
	// containsAll decides through structuralKey, not equalValues, so its order rules need their own.
	killed(
		"contains-all-key-order-sensitive",
		"object/array equality",
		[edit(CONDITIONS, "Object.keys(value).sort()", "Object.keys(value)")],
		["op-containsall-object-key-order-ga", "op-containsall-object-key-order-gd"],
		"[{b: 2, a: 1}] would not contain {a: 1, b: 2}: containsAll would depend on member order.",
	),
	killed(
		"contains-all-array-order-insensitive",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				// Literal source anchors for structuralKey's template; `${...}` must not interpolate.
				// oxlint-disable-next-line no-template-curly-in-string
				'return `array:[${values.join(",")}]`;',
				// oxlint-disable-next-line no-template-curly-in-string
				'return `array:[${values.sort().join(",")}]`;',
			),
		],
		["op-containsall-array-order-ga", "op-containsall-array-order-gd"],
		"[[1, 2]] would contain [2, 1]: containsAll would ignore element order.",
	),
	killed(
		"not-equals-reference",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				"notEquals: { evaluate: (actual, expected) => !equalValues(actual, expected) },",
				"notEquals: { evaluate: (actual, expected) => actual !== expected },",
			),
		],
		[
			"mx-notequals-array-array-ga",
			"mx-notequals-array-array-gd",
			"mx-notequals-object-object-ga",
			"mx-notequals-object-object-gd",
		],
		"Equal arrays or objects held in different snapshots would be not-equal by reference.",
	),
	killed(
		"one-of-reference-membership",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				"? expected.some((item) => equalValues(actual, item))",
				"? expected.includes(actual)",
			),
		],
		[
			"mx-oneof-array-array-ga",
			"mx-oneof-array-array-gd",
			"mx-oneof-object-array-ga",
			"mx-oneof-object-array-gd",
		],
		"An array or object fact would not be found among structurally equal members.",
	),
	killed(
		"none-of-reference-membership",
		"object/array equality",
		[
			edit(
				CONDITIONS,
				"? !expected.some((item) => equalValues(actual, item))",
				"? !expected.includes(actual)",
			),
		],
		[
			"mx-noneof-array-array-ga",
			"mx-noneof-array-array-gd",
			"mx-noneof-object-array-ga",
			"mx-noneof-object-array-gd",
		],
		"An array or object fact equal to a member would count as absent.",
	),
	killed(
		"empty-string-contains",
		"empty-string contains",
		[edit(CONDITIONS, "? expected.length > 0", "? true")],
		["op-contains-string-empty-needle-ga"],
		'"abc" contains "" would be true instead of unknown.',
	),
	killed(
		"size-equals-code-points",
		"sizeEquals/string-limit counting",
		[edit(CONDITIONS, "? actual.length === expected", "? [...actual].length === expected")],
		["op-size-code-units-ga", "op-size-not-code-points-gd"],
		"A non-BMP character would have size 1.",
	),
	killed(
		"string-limit-code-points",
		"sizeEquals/string-limit counting",
		[
			edit(
				INPUT,
				'if (typeof value === "string" && value.length > MAX.string)',
				'if (typeof value === "string" && [...value].length > MAX.string)',
			),
		],
		["lim-string-514-context", "lim-string-513-context"],
		"257 non-BMP characters (514 code units) would fit a 512 code-point budget.",
	),
	// R28: one result-to-unknown mutant per value operator (contains has two result branches).
	falseAsUnknown(
		"equals-false-as-unknown",
		"equals",
		[
			edit(
				CONDITIONS,
				"equals: { evaluate: (actual, expected) => equalValues(actual, expected) },",
				'equals: { evaluate: (actual, expected) => equalValues(actual, expected) || "unknown" },',
			),
		],
		["op-eq-string-false-gd", "mx-equals-null-boolean-gd"],
	),
	falseAsUnknown(
		"not-equals-false-as-unknown",
		"notEquals",
		[
			edit(
				CONDITIONS,
				"notEquals: { evaluate: (actual, expected) => !equalValues(actual, expected) },",
				'notEquals: { evaluate: (actual, expected) => !equalValues(actual, expected) || "unknown" },',
			),
		],
		["op-neq-false-gd", "mx-notequals-object-object-gd"],
	),
	falseAsUnknown(
		"one-of-false-as-unknown",
		"oneOf",
		[orUnknown(CONDITIONS, "? expected.some((item) => equalValues(actual, item))")],
		["op-oneof-false-gd"],
	),
	falseAsUnknown(
		"none-of-false-as-unknown",
		"noneOf",
		[orUnknown(CONDITIONS, "? !expected.some((item) => equalValues(actual, item))")],
		["op-noneof-false-gd", "mx-noneof-object-array-gd"],
	),
	falseAsUnknown(
		"contains-array-false-as-unknown",
		"contains",
		[orUnknown(CONDITIONS, "? actual.some((item) => equalValues(item, expected))")],
		["op-contains-array-false-gd", "mx-contains-array-null-gd"],
	),
	falseAsUnknown(
		"contains-string-false-as-unknown",
		"contains",
		[orUnknown(CONDITIONS, "? actual.includes(expected)")],
		["op-contains-string-false-gd"],
	),
	falseAsUnknown(
		"contains-all-false-as-unknown",
		"containsAll",
		[orUnknown(CONDITIONS, "? containsAll(actual, expected, cache)")],
		["op-containsall-false-gd"],
	),
	falseAsUnknown(
		"size-equals-false-as-unknown",
		"sizeEquals",
		[orUnknown(CONDITIONS, "? actual.length === expected")],
		["op-size-array-false-gd", "op-size-not-code-points-gd"],
	),
	falseAsUnknown(
		"starts-with-false-as-unknown",
		"startsWith",
		[orUnknown(CONDITIONS, "? actual.startsWith(expected)")],
		["op-starts-false-gd"],
	),
	falseAsUnknown(
		"ends-with-false-as-unknown",
		"endsWith",
		[orUnknown(CONDITIONS, "? actual.endsWith(expected)")],
		["op-ends-false-gd"],
	),
	falseAsUnknown(
		"less-than-false-as-unknown",
		"lessThan",
		[orUnknown(CONDITIONS, "(left, right) => left < right")],
		["op-lt-number-false-gd", "mx-lessthan-number-number-gd", "mx-lessthan-string-string-gd"],
	),
	falseAsUnknown(
		"less-than-or-equal-false-as-unknown",
		"lessThanOrEqual",
		[orUnknown(CONDITIONS, "(left, right) => left <= right")],
		["op-lte-false-gd"],
	),
	falseAsUnknown(
		"greater-than-false-as-unknown",
		"greaterThan",
		[orUnknown(CONDITIONS, "(left, right) => left > right")],
		["mx-greaterthan-number-number-gd", "op-gt-negative-zero-gd"],
	),
	falseAsUnknown(
		"greater-than-or-equal-false-as-unknown",
		"greaterThanOrEqual",
		[orUnknown(CONDITIONS, "(left, right) => left >= right")],
		["op-gte-false-gd"],
	),
	falseAsUnknown(
		"exists-false-as-unknown",
		"exists",
		[orUnknown(CONDITIONS, "const result = actual.exists === (node.value ?? true)")],
		["op-exists-absent-gd", "op-exists-false-present-gd", "mv-exists-fact-missing-gd"],
	),
	killed(
		"ordering-false-as-unknown",
		"ordering results replaced by unknown",
		[
			edit(
				CONDITIONS,
				ORDERED_RETURN,
				'return compare(actual, expected as number | string) || "unknown";',
			),
		],
		["op-lt-number-false-gd"],
		"A known false comparison of any ordering operator would trigger a guarded deny.",
	),
	// C6: each operator's literal constraint is observable through the compile matrix.
	dropConstraint("oneOf", "nonEmptyArray", [
		...rejectedLiterals("oneOf", NOT_ARRAY),
		"pc-literal-oneof-empty-array",
	]),
	dropConstraint("noneOf", "nonEmptyArray", [
		...rejectedLiterals("noneOf", NOT_ARRAY),
		"pc-literal-noneof-empty-array",
	]),
	dropConstraint("containsAll", "nonEmptyArray", [
		...rejectedLiterals("containsAll", NOT_ARRAY),
		"pc-literal-containsall-empty-array",
	]),
	dropConstraint("sizeEquals", "nonNegativeInteger", [
		...rejectedLiterals("sizeEquals", NOT_NUMBER),
		"pc-literal-sizeequals-negative",
		"pc-literal-sizeequals-fraction",
	]),
	dropConstraint("startsWith", "nonEmptyString", [
		...rejectedLiterals("startsWith", NOT_STRING),
		"pc-literal-startswith-empty",
	]),
	dropConstraint("endsWith", "nonEmptyString", rejectedLiterals("endsWith", NOT_STRING)),
	dropConstraint("lessThan", "ordered", rejectedLiterals("lessThan", NOT_ORDERED)),
	dropConstraint("lessThanOrEqual", "ordered", rejectedLiterals("lessThanOrEqual", NOT_ORDERED)),
	dropConstraint("greaterThan", "ordered", rejectedLiterals("greaterThan", NOT_ORDERED)),
	dropConstraint("greaterThanOrEqual", "ordered", [
		...rejectedLiterals("greaterThanOrEqual", NOT_ORDERED),
		"pc-literal-greaterthanorequal-object",
	]),
	killed(
		"literal-constraint-exists",
		"literal constraint",
		[
			edit(
				CONDITIONS,
				'if (hasOwn(value, "value") && typeof value.value !== "boolean")',
				"if (false)",
			),
		],
		[...rejectedLiterals("exists", NOT_BOOLEAN), "pc-exists-non-boolean"],
		"A non-boolean exists value would compile instead of rejecting the policy.",
	),
	limit(
		"string",
		"string: 512,",
		"511",
		["op-size-512-units-ga"],
		"killed",
		"A 512-unit string would be refused.",
	),
	limit(
		"string",
		"string: 512,",
		"513",
		["lim-string-513-context"],
		"killed",
		"A 513-unit string would be admitted.",
	),
	limit(
		"permission",
		"permission: 257,",
		"256",
		["lim-permission-257"],
		"killed",
		"The valid 257-character permission would be refused.",
	),
	limit(
		"permission",
		"permission: 257,",
		"258",
		["lim-permission-257"],
		"survives",
		"Non-independent: every 258-character permission also breaks the 128-character name grammar, so no admitted input exceeds 257 with valid names.",
	),
	limit("id", "id: 128,", "127", ["lim-id-128"], "killed", "A 128-unit id would be refused."),
	limit("id", "id: 128,", "129", ["lim-id-129"], "killed", "A 129-unit id would be admitted."),
	limit("keys", "keys: 64,", "63", ["lim-keys-64"], "killed", "A 64-key object would be refused."),
	limit("keys", "keys: 64,", "65", ["lim-keys-65"], "killed", "A 65-key object would be admitted."),
	limit(
		"array",
		"array: 128,",
		"127",
		["lim-array-128"],
		"killed",
		"A 128-element array would be refused.",
	),
	limit(
		"array",
		"array: 128,",
		"129",
		["lim-array-129"],
		"killed",
		"A 129-element array would be admitted.",
	),
	limit(
		"depth",
		"depth: 16,",
		"15",
		["lim-depth-context-16"],
		"killed",
		"Depth 16 would be refused.",
	),
	limit(
		"depth",
		"depth: 16,",
		"17",
		["lim-depth-context-17"],
		"killed",
		"Depth 17 would be admitted.",
	),
	limit(
		"nodes",
		"nodes: 1024,",
		"1023",
		["lim-nodes-1024"],
		"killed",
		"1,024 nodes would be refused.",
	),
	limit(
		"nodes",
		"nodes: 1024,",
		"1025",
		["lim-nodes-1025"],
		"killed",
		"1,025 nodes would be admitted.",
	),
	limit(
		"resource-definitions",
		"resourceDefinitions: 128,",
		"127",
		["lim-resources-128"],
		"killed",
		"128 resource types would be refused.",
	),
	limit(
		"resource-definitions",
		"resourceDefinitions: 128,",
		"129",
		["lim-resources-129"],
		"killed",
		"129 resource types would compile.",
	),
	limit(
		"role-definitions",
		"roleDefinitions: 128,",
		"127",
		["lim-roles-128"],
		"killed",
		"128 roles would be refused.",
	),
	limit(
		"role-definitions",
		"roleDefinitions: 128,",
		"129",
		["lim-roles-129"],
		"killed",
		"129 roles would compile.",
	),
	limit("rules", "rules: 256,", "255", ["lim-rules-256"], "killed", "256 rules would be refused."),
	limit("rules", "rules: 256,", "257", ["lim-rules-257"], "killed", "257 rules would compile."),
	limit(
		"total-rules",
		"totalRules: 4096,",
		"4095",
		["lim-total-rules-4096"],
		"killed",
		"4,096 direct rules would be refused.",
	),
	limit(
		"total-rules",
		"totalRules: 4096,",
		"4097",
		["lim-total-rules-4097"],
		"killed",
		"4,097 direct rules would compile.",
	),
	limit(
		"assignments",
		"assignments: 256,",
		"255",
		["lim-assignments-256"],
		"killed",
		"256 assignments would be refused.",
	),
	limit(
		"assignments",
		"assignments: 256,",
		"257",
		["lim-assignments-257"],
		"killed",
		"257 assignments would be admitted.",
	),
	limit(
		"principals",
		"principals: 64,",
		"63",
		["lim-principals-64"],
		"killed",
		"64 principals would be refused.",
	),
	limit(
		"principals",
		"principals: 64,",
		"65",
		["lim-principals-65"],
		"killed",
		"65 principals would be admitted.",
	),
	limit(
		"assignment-nodes",
		"assignmentNodes: 4096,",
		"2560",
		["lim-assignments-256"],
		"killed",
		"256 valid assignments (2,561 nodes) would be refused.",
	),
	limit(
		"assignment-nodes",
		"assignmentNodes: 4096,",
		"4097",
		["lim-assignments-256", "lim-assignments-257"],
		"survives",
		"Non-independent: valid collections have at most 2,561 nodes and larger ones are malformed with the same code.",
	),
	limit(
		"ancestry",
		"ancestry: 16,",
		"15",
		["lim-ancestry-16"],
		"killed",
		"A 16-ancestor chain would be refused.",
	),
	limit(
		"ancestry",
		"ancestry: 16,",
		"17",
		["lim-ancestry-17-policy"],
		"killed",
		"An 18-type parent chain would compile.",
	),
	limit(
		"trace",
		"trace: 64,",
		"1",
		["dp-allow", "dp-deny-wins"],
		"survives",
		"Unreachable: traces belong to explain(), which the contract excludes.",
	),
	limit(
		"explanation-nodes",
		"explanationNodes: 256,",
		"1",
		["dp-allow", "lg-nested-ga"],
		"survives",
		"Unreachable: condition detail belongs to explain(), which the contract excludes.",
	),
	limit(
		"fields",
		"fields: 64,",
		"63",
		["lim-fields-64"],
		"killed",
		"64 field patterns would be refused.",
	),
	limit(
		"fields",
		"fields: 64,",
		"65",
		["lim-fields-65"],
		"killed",
		"65 field patterns would compile.",
	),
	limit(
		"condition-nodes",
		"conditionNodes: 256,",
		"255",
		["lim-condition-nodes-256"],
		"killed",
		"A 256-node condition would be refused.",
	),
	limit(
		"condition-nodes",
		"conditionNodes: 256,",
		"257",
		["lim-condition-nodes-257"],
		"killed",
		"A 257-node condition would compile.",
	),
	limit(
		"compiled-weight",
		"compiledWeight: 16_384,",
		"16_383",
		["lim-weight-16384"],
		"killed",
		"Weight 16,384 would be refused.",
	),
	limit(
		"compiled-weight",
		"compiledWeight: 16_384,",
		"16_385",
		["lim-weight-16385"],
		"killed",
		"Weight 16,385 would compile.",
	),
	limit(
		"compiled-rules-per-role",
		"compiledRulesPerRole: 4_096,",
		"4_095",
		["lim-total-rules-4096"],
		"killed",
		"A role with exactly 4,096 effective rules would be refused.",
	),
	limit(
		"compiled-rules-per-role",
		"compiledRulesPerRole: 4_096,",
		"4_097",
		["lim-total-rules-4096", "lim-total-rules-4097"],
		"survives",
		"Non-independent: effective rules per role never exceed total direct rules, which totalRules caps at 4,096 first.",
	),
	killed(
		"policy-depth-53",
		"observable-limit",
		[edit(INPUT, "depth: MAX.depth * 3 + 6,", "depth: MAX.depth * 3 + 5,")],
		["w-depth-deepest-core"],
		"The deepest valid policy (depth 54) would be refused.",
	),
	survives(
		"policy-depth-55",
		"observable-limit",
		[edit(INPUT, "depth: MAX.depth * 3 + 6,", "depth: MAX.depth * 3 + 7,")],
		["w-depth-deepest-core", "lim-depth-policy-55"],
		"Non-independent: a depth-55 policy also exceeds the condition or literal depth limit.",
	),
	killed(
		"policy-keys-127",
		"observable-limit",
		[
			edit(
				INPUT,
				"keys: Math.max(MAX.resourceDefinitions, MAX.roleDefinitions) + 1,",
				"keys: Math.max(MAX.resourceDefinitions, MAX.roleDefinitions) - 1,",
			),
		],
		["lim-roles-128"],
		"128 roles would fail the policy snapshot.",
	),
	survives(
		"policy-keys-128",
		"observable-limit",
		[
			edit(
				INPUT,
				"keys: Math.max(MAX.resourceDefinitions, MAX.roleDefinitions) + 1,",
				"keys: Math.max(MAX.resourceDefinitions, MAX.roleDefinitions) + 0,",
			),
		],
		["lim-roles-128", "lim-roles-129", "lim-resources-129"],
		"Equivalent for the projection: 129 roles or types fail at the snapshot instead of the count check, both policy_rejected without a subcode.",
	),
	killed(
		"policy-nodes-32767",
		"observable-limit",
		[edit(INPUT, "nodes: MAX.totalRules * 8,", "nodes: MAX.totalRules * 8 - 1,")],
		["lim-policy-nodes-32768"],
		"A 32,768-node policy would be refused.",
	),
	killed(
		"policy-nodes-32769",
		"observable-limit",
		[edit(INPUT, "nodes: MAX.totalRules * 8,", "nodes: MAX.totalRules * 8 + 1,")],
		["lim-policy-nodes-32769"],
		"A 32,769-node policy would compile.",
	),
	killed(
		"policy-array-255",
		"observable-limit",
		[edit(INPUT, "array: MAX.totalRules,", "array: 255,")],
		["lim-rules-256"],
		"A 256-rule role would fail the policy snapshot.",
	),
	survives(
		"policy-array-4097",
		"observable-limit",
		[edit(INPUT, "array: MAX.totalRules,", "array: MAX.totalRules + 1,")],
		["lim-total-rules-4097", "lim-rules-257"],
		"Non-independent: every policy array has a smaller semantic limit.",
	),
	survives(
		"assignment-depth-17",
		"observable-limit",
		[
			edit(
				INPUT,
				"array: MAX.assignments,\n\tdepth: MAX.depth,",
				"array: MAX.assignments,\n\tdepth: MAX.depth + 1,",
			),
		],
		["lim-assignments-256", "v-assignment-applies-to"],
		"Non-independent: valid assignments are four levels deep; deeper ones are malformed with the same code.",
	),
	survives(
		"negative-zero-normalization-only",
		"negative zero",
		[NORMALIZE_ZERO],
		NEGATIVE_ZERO_PROBES,
		"Equivalent alone: === treats -0 and 0 as equal, ordering is unchanged, and JSON.stringify writes -0 as 0.",
	),
	survives(
		"negative-zero-equality-only",
		"negative zero",
		[SIGNED_EQUALITY],
		NEGATIVE_ZERO_PROBES,
		"Equivalent alone: snapshots normalize -0 before any equality runs, and non-finite numbers never reach it.",
	),
	killed(
		"negative-zero-compound",
		"negative zero",
		[NORMALIZE_ZERO, SIGNED_EQUALITY],
		["op-eq-negative-zero-fact-ga"],
		"Together, a -0 fact no longer equals a 0 literal.",
	),
	killed(
		"decoder-duplicates",
		"decoder",
		[
			edit(
				DECODER,
				"if (frame.keys.has(key)) duplicate = true;",
				"if (frame.keys.has(key)) duplicate = false;",
			),
		],
		["w-dup-contract", "w-dup-escaped"],
		"Duplicates would be admitted, the last one winning.",
	),
	killed(
		"decoder-bom",
		"decoder",
		[edit(DECODER, "bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf", "false")],
		["w-enc-bom"],
		"A BOM would reach the scan and be reported as syntax.",
	),
	killed(
		"decoder-trailing-tokens",
		"decoder",
		[edit(DECODER, "if (pos === length) break;", "break;")],
		["w-syn-trailing-garbage", "w-syn-trailing-value"],
		"Trailing content would be ignored.",
	),
	killed(
		"decoder-property-setter",
		"decoder",
		[
			edit(
				DECODER,
				"Object.defineProperty(top.container, top.key, {",
				"(top.container as Record<string, unknown>)[top.key] = value;\n\t\t\tObject.defineProperty({}, top.key, {",
			),
		],
		["s-proto-context-null", "s-proto-context-scalar", "w-env-proto-member"],
		"Assignment would run the __proto__ setter and drop or reinterpret the key.",
	),
	killed(
		"decoder-utf8-lenient",
		"decoder",
		[edit(DECODER, "fatal: true", "fatal: false")],
		["w-enc-invalid-byte"],
		"Invalid UTF-8 would become U+FFFD and be admitted.",
	),
	killed(
		"decoder-depth-127",
		"decoder",
		[edit(DECODER, "open > MAX_WIRE_DEPTH", "open > MAX_WIRE_DEPTH - 1")],
		["w-depth-exact"],
		"128 levels would be too_deep.",
	),
	killed(
		"decoder-depth-129",
		"decoder",
		[edit(DECODER, "open > MAX_WIRE_DEPTH", "open > MAX_WIRE_DEPTH + 1")],
		["w-depth-one-past"],
		"129 levels would be admitted.",
	),
	killed(
		"decoder-depth-before-syntax",
		"decoder",
		[
			edit(
				DECODER,
				"if (open > MAX_WIRE_DEPTH) tooDeep = true;",
				'if (open > MAX_WIRE_DEPTH) return { ok: false, rejection: "too_deep" };',
			),
		],
		["w-syn-after-depth"],
		"Stopping at the depth violation would hide the later syntax error.",
	),
	killed(
		"decoder-class-order",
		"decoder",
		[
			edit(
				DECODER,
				'const rejection = tooDeep ? "too_deep" : duplicate ? "duplicate_key" : undefined;',
				'const rejection = duplicate ? "duplicate_key" : tooDeep ? "too_deep" : undefined;',
			),
		],
		// w-depth-then-duplicate cannot witness this: duplicate tracking stops at the depth violation.
		["w-duplicate-then-depth"],
		"duplicate_key would precede too_deep.",
	),
	killed(
		"decoder-size-exact",
		"decoder",
		[edit(DECODER, "bytes.byteLength > MAX_WIRE_BYTES", "bytes.byteLength >= MAX_WIRE_BYTES")],
		["w-size-exact"],
		"1,048,576 bytes would be too_large.",
	),
	killed(
		"decoder-size-one-past",
		"decoder",
		[edit(DECODER, "bytes.byteLength > MAX_WIRE_BYTES", "bytes.byteLength > MAX_WIRE_BYTES + 1")],
		["w-size-one-past"],
		"1,048,577 bytes would be admitted.",
	),
	killed(
		"decoder-request-resource",
		"decoder",
		[edit(DECODER, 'if (Object.hasOwn(request, "resource")) return undefined;', "")],
		["w-env-request-resource"],
		"A request carrying resource would reach Core.",
	),
	killed(
		"decoder-contract-version",
		"decoder",
		[edit(DECODER, "if (root.contract !== DECISION_CONTRACT_ID) return undefined;", "")],
		["w-env-unknown-version"],
		"An unknown contract version would be admitted.",
	),
];
