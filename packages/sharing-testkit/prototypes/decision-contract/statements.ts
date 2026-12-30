import type {
	MaxCoverageRow,
	SnapshotProfileRow,
	StatementCategory,
	StatementEvidence,
	UnobservableRow,
} from "./manifest.js";

/**
 * ROLEBOOK-72 statement index source for `rolebook/decision-contract/v1` (R1, R4, R5, R16, R17,
 * R24). Each statement has one category: C (Core-derived, with file/symbol evidence), H
 * (host-inherited, with the ECMAScript operation), or W (contract-owned, with its rationale).
 * Links to vectors and probes are derived from the vectors' own statement lists when the corpus
 * is generated. A statement no vector can exercise carries a written exemption instead.
 */
export interface StatementSource {
	readonly id: string;
	readonly category: StatementCategory;
	readonly text: string;
	readonly evidence: StatementEvidence;
	readonly exemption?: string;
}

const w = (id: string, text: string, rationale: string, exemption?: string): StatementSource =>
	exemption === undefined
		? { id, category: "W", text, evidence: { rationale } }
		: { id, category: "W", text, evidence: { rationale }, exemption };
const h = (id: string, text: string, operation: string): StatementSource => ({
	id,
	category: "H",
	text,
	evidence: { operation },
});
const c = (id: string, text: string, file: string, symbol: string, exemption?: string) =>
	exemption === undefined
		? ({ id, category: "C", text, evidence: { file, symbol } } as const)
		: ({ id, category: "C", text, evidence: { file, symbol }, exemption } as const);

const POLICY = "src/internal/policy.ts";
const INPUT = "src/internal/input.ts";
const CONDITIONS = "src/internal/conditions.ts";
const RUNTIME = "src/internal/runtime.ts";

export const STATEMENT_SOURCES: readonly StatementSource[] = [
	w(
		"W1",
		"An input is at most 1,048,576 bytes; a longer input is wire_rejected too_large.",
		"Bounds this internal reference profile only. It is not a Core limit and not a supported-size promise for any service or offline format.",
	),
	w(
		"W2",
		"An input is well-formed UTF-8 and does not start with the bytes EF BB BF; otherwise it is wire_rejected encoding.",
		"Exact bytes are the unit of comparison, so the profile admits one encoding and no byte-order mark.",
	),
	w(
		"W3",
		"An input is exactly one JSON text (RFC 8259) with only space, tab, line feed and carriage return as whitespace, and nothing but that whitespace after the root value; otherwise it is wire_rejected syntax.",
		"Matches the grammar JSON.parse accepts, with no extensions.",
	),
	w(
		"W4",
		"Container depth counts the root object or array as level 1 and each nested object or array as one more level; scalars add none. Depth above 128 is wire_rejected too_deep. The budget admits the deepest valid Core policy (contract depth 56).",
		"Bounds the scan without recursion while admitting every Core structure; distinct from Core's snapshot depth (C9).",
	),
	w(
		"W5",
		"Member names are compared after escape decoding; a name repeated within one object, at any depth, is wire_rejected duplicate_key.",
		"JSON.parse keeps the last duplicate silently; this profile refuses the ambiguity instead.",
	),
	w(
		"W6",
		"A refused input reports the first class it violates in the order too_large, encoding, syntax, too_deep, duplicate_key, envelope, regardless of where in the input each violation occurs.",
		"One global order makes the class deterministic for inputs with several faults. A simpler order would be a specification revision.",
	),
	w(
		"W7",
		"The decoder scans once, iteratively, with working memory bounded by the admitted byte length. It never recurses on input depth and adds no rejection limit beyond W1-W5 (no node, string or number limits).",
		"Resource use stays proportional to the admitted input; the class order of W6 is established by finishing the syntax scan after an earlier depth or duplicate violation.",
	),
	w(
		"W8",
		"There are two closed envelopes: check {contract, policy, binding, resource, request} and policy {contract, policy}. Member order is free.",
		"The harness needs the resource separately (R10); canonical serialization needs only a policy.",
	),
	w(
		"W9",
		"contract must be the string rolebook/decision-contract/v1; any other value is wire_rejected envelope.",
		"Unknown versions are refused rather than guessed (R10).",
	),
	w(
		"W10",
		"A missing or unknown envelope member, or an inner member (policy, binding, resource, request) that is not a JSON object, is wire_rejected envelope.",
		"The envelope is closed; Core validates everything inside the inner objects.",
	),
	w(
		"W11",
		"request must not have its own member resource, whatever its value; otherwise wire_rejected envelope. This is the one named exception to leaving inner validation to Core.",
		"The harness inserts the separately supplied resource (W13).",
	),
	w(
		"W12",
		"A wire rejection is the outcome wire_rejected with its class. Core is not invoked and no DecisionCode is produced.",
		"Keeps decoder admission separate from authorization semantics (R3).",
	),
	w(
		"W13",
		"A check envelope is evaluated as createAuthorizer(policy, { onInternalError }).bind(binding).check(request), where request is a copy of the request member with resource added as an own data property. The merged one-shot entry point is not used.",
		"Exercises the public bound API the accepted Option A specifies (R12).",
	),
	w(
		"W14",
		"A policy envelope is evaluated as canonicalPolicyJson(policy). Its outcome is canonical with the exact string and the lowercase hex SHA-256 of its UTF-8 bytes.",
		"Separately claimable canonical feature (R13).",
	),
	w(
		"W15",
		"A PolicyError thrown while compiling or canonicalizing the policy is the outcome policy_rejected, with no subcode. Core's PolicyError.code is not projected in v1 and no code is read from messages.",
		"The accepted specification projects no policy issue code; Core now has PolicyError.code, and projecting it would be a new, versioned feature.",
	),
	w(
		"W16",
		"The required projection is the outcome category and, for decisions, allowed and code. reason, permission, policyVersion, traces and explain() are excluded.",
		"Base decision equivalence (R12).",
	),
	w(
		"W17",
		"The separately claimable matched feature compares effect, role, permission and via {type, id} when present, or the absence of a match (null).",
		"Attribution is deterministic in Core (C21) but is diagnostic, not part of the base claim (R18).",
	),
	w(
		"W18",
		"Canonical policy bytes are a separately claimable feature; a minimal decision implementation need not claim them.",
		"R13.",
	),
	w(
		"W19",
		"Any onInternalError notification, any non-PolicyError throw, and any malformed decision fails the run. None ever satisfies a rejection or denial expectation.",
		"A fault that looks like INVALID_REQUEST must not pass as one (R12, R14).",
		"No admitted input produces an internal error in the pinned Core; this is enforced by evaluate.ts and checked with injected faulty Core stubs in tests/decision-contract-conformance.test.ts and by the mutation harness's fault handling.",
	),
	w(
		"W20",
		"An implementation declares the features it supports (decision, matched, canonical). A vector needing an unsupported base feature is reported unsupported; an unsupported matched expectation is reported, never approximated.",
		"R21, A4.",
		"Exercised by runVector tests with reduced feature sets, not by a vector.",
	),
	w(
		"W21",
		"This is an internal, unpublished self-conformance reference, not an approved external wire format. After a freeze or external use, any observable semantic or admission change needs a new contract identifier; identifiers are never reused for changed meanings. Version negotiation belongs to ROLEBOOK-88; service and offline input formats (ROLEBOOK-88, ROLEBOOK-89) remain undecided and do not inherit this profile.",
		"R5, R21.",
	),
	w(
		"W22",
		"Admitted values reach Core exactly as JSON.parse without a reviver builds them: null and booleans directly, numbers per H1-H4, strings as exact UTF-16 code units, arrays densely in order, objects as own enumerable data properties. Nothing is defaulted, removed or coerced, and a missing member is not null.",
		"R6, R11.",
	),
	w(
		"W23",
		"The legacy core-decision-suite-v1 profile (4 MiB, depth 32, 100,000 nodes, no unpaired surrogates, safe numbers only, its own envelope) is a different input domain and not a subset of this one. Decoded values are compared only on the shared lexical domain, and the 17 legacy cases are projected at test time into check envelopes, supplying attributes: {} where trustedResource() defaulted it.",
		"R9.",
		"Verified by the legacy-domain tests in tests/decision-contract-decoder.test.ts and tests/decision-contract-conformance.test.ts, which read the unchanged suite rather than a copy.",
	),
	h(
		"H1",
		"A number token converts to the Number value of its decimal (round to nearest, ties to even). 9007199254740993 becomes 9007199254740992.",
		"ECMAScript StringToNumber / RoundMVResult, as used by JSON.parse",
	),
	h(
		"H2",
		"A number token too large for binary64 converts to +Infinity or -Infinity.",
		"ECMAScript StringToNumber (overflow)",
	),
	h(
		"H3",
		"A number token too small converts to a subnormal value or to a signed zero.",
		"ECMAScript StringToNumber (underflow)",
	),
	h(
		"H4",
		"-0, -0.0 and negative underflow keep the negative sign until Core snapshots them.",
		"ECMAScript StringToNumber; Number::sameValue distinguishes -0",
	),
	h(
		"H5",
		"A \\uXXXX escape denotes one UTF-16 code unit, including an unpaired surrogate. Strings are not normalized, folded or trimmed.",
		"ECMAScript JSON.parse string literal semantics (UTF16EncodeCodePoint of escapes)",
	),
	h(
		"H6",
		"Object members become own enumerable data properties, never through [[Set]]; __proto__, constructor and prototype are ordinary own properties.",
		"ECMAScript CreateDataProperty, as used by JSON.parse InternalizeJSONProperty",
	),
	h(
		"H7",
		"Own string keys enumerate integer indices in ascending order first, then other strings in creation order.",
		"ECMAScript OrdinaryOwnPropertyKeys",
	),
	h(
		"H8",
		"Strings compare by UTF-16 code unit sequence.",
		"ECMAScript IsLessThan on String values",
	),
	h(
		"H9",
		"String length, includes, startsWith and endsWith count and match UTF-16 code units.",
		"ECMAScript String.prototype.length / includes / startsWith / endsWith",
	),
	h(
		"H10",
		"-0 and +0 are equal under ===, <, <=, > and >=.",
		"ECMAScript IsStrictlyEqual and Number::lessThan",
	),
	h(
		"H11",
		"Serialized scalars use JSON.stringify: Number::toString for numbers (-0 as 0), raw non-ASCII text, short escapes for quote, backslash and \\b \\f \\n \\r \\t, lowercase \\u00XX for other controls, and lowercase \\uXXXX for unpaired surrogates.",
		"ECMAScript JSON.stringify SerializeJSONProperty / QuoteJSONString",
	),
	h(
		"H12",
		"Object keys are ordered with the default sort, by UTF-16 code unit.",
		"ECMAScript Array.prototype.sort with no comparator (SortCompare)",
	),
	c(
		"C1",
		"A policy is snapshotted under POLICY_SNAPSHOT and may hold only version, resources and roles; version, when present, is a non-empty string of at most 512 code units and affects neither decisions nor canonical bytes.",
		POLICY,
		"function snapshotPolicy",
	),
	c(
		"C2",
		"There are 1-128 resource types; each has 1-128 distinct safe-name actions and an optional declared parent; parent chains are acyclic with at most 16 ancestors.",
		POLICY,
		"function validateResourceDefinition",
	),
	c(
		"C3",
		"There are 1-128 roles; each has a declared scope, at most 256 rules, and distinct, existing, same-scope inherited roles without cycles.",
		POLICY,
		"function validateRoleDefinition",
	),
	c(
		"C4",
		"A rule has effect allow or deny, a declared permission resource:action or resource:* within the role's scope subtree, and optional fields of 1-64 patterns.",
		POLICY,
		"function validateRule",
	),
	c(
		"C5",
		"A condition is all/any/none with 1-256 children, not with one condition, or a fact/operator/value leaf; at most 256 nodes and depth 16; facts are subject/resource/context plus 1-16 safe-name segments; exists takes an optional boolean.",
		CONDITIONS,
		"function validateConditionNode",
	),
	c(
		"C6",
		"Literal operands are checked at compilation: oneOf, noneOf and containsAll need a non-empty array; sizeEquals a non-negative integer; startsWith and endsWith a non-empty string; ordering a number or string. A literal containing a fact key is rejected; an exact {fact} operand is a reference checked at evaluation.",
		CONDITIONS,
		"function validateLiteralOperand",
	),
	c(
		"C7",
		"Direct rules total at most 4,096; summed effective rules at most 16,384; one role's effective rules at most 4,096, which only the total-rules cap can bound in practice.",
		POLICY,
		"function compileRoleClosures",
	),
	c(
		"C8",
		"Snapshots admit JSON-like values only: strings of at most 512 code units, finite numbers (-0 becomes +0), dense arrays and plain objects whose keys match the safe-name grammar other than __proto__, prototype and constructor, within the profile's array, key, depth and node budgets.",
		INPUT,
		"function snapshotNode",
	),
	c(
		"C9",
		"Snapshot profiles: RUNTIME 128 array / 16 depth / 64 keys / 1,024 nodes; FACT_ENVELOPE 128 / 17 / 64 / 1,024; ASSIGNMENT 256 / 16 / 64 / 4,096; POLICY 4,096 / 54 / 129 / 32,768.",
		INPUT,
		"export const POLICY_SNAPSHOT",
	),
	c(
		"C10",
		"A binding is checked in the order: allowed keys (INVALID_REQUEST), subject (INVALID_SUBJECT), assignments (INVALID_ASSIGNMENT), principals (INVALID_SUBJECT), context (INVALID_REQUEST).",
		RUNTIME,
		"function snapshotBinding",
	),
	c(
		"C11",
		"A subject has a safe-name type, an opaque id of 1-128 code units and optional plain attributes, and nothing else.",
		INPUT,
		"export function subjectShape",
	),
	c(
		"C12",
		"Principals are at most 64 distinct references in the subject grammar, none equal to the subject.",
		RUNTIME,
		"function snapshotPrincipals",
	),
	c(
		"C13",
		"An assignment has exactly subject, role and scope; scope has exactly resource and appliesTo (self or descendants); there are at most 256.",
		RUNTIME,
		"function validAssignment",
	),
	c(
		"C14",
		"A request has only permission, resource and an optional field; permission is a concrete declared resource:action of at most 257 characters; field is a path of 1-16 safe-name segments of at most 512 code units.",
		RUNTIME,
		"function prepareRequest",
	),
	c(
		"C15",
		"After the binding, a check fails at the first of: request shape (INVALID_REQUEST), declared permission (INVALID_REQUEST), resource (RESOURCE_MISMATCH), unknown role in any assignment (UNKNOWN_ROLE), role/scope mismatch (INVALID_ASSIGNMENT).",
		RUNTIME,
		"function evaluatePreparedRequest",
	),
	c(
		"C16",
		"The resource has exactly ref, ancestors and attributes; ref's type is the permission's type; ancestors are at most 16 references following the declared parent types to the root.",
		RUNTIME,
		"function normalizeResource",
	),
	c(
		"C17",
		"An assignment applies when its subject is the bound subject or a principal and its scope is the resource, or an ancestor with appliesTo descendants.",
		RUNTIME,
		"function collectApplicableRoles",
	),
	c(
		"C18",
		"Roles inherit complete rules, denies included; a matched rule names the role that defines it.",
		POLICY,
		"function compileRule",
	),
	c(
		"C19",
		"Every applicable deny is tried before any allow: the first matching deny is EXPLICIT_DENY, else the first matching allow is ALLOWED, else NOT_GRANTED.",
		RUNTIME,
		"function decideByRules",
	),
	c(
		"C20",
		"A rule matches when its permission matches, its fields match (an allow needs a requested field one pattern matches exactly; a deny matches a resource-wide request or any overlapping field), and its condition is true, or unknown for a deny.",
		RUNTIME,
		"function ruleMismatch",
	),
	c(
		"C21",
		"Applicable rules are collected from the subject's own assignments first, then principals' assignments in assignment order, inherited rules before own rules, each rule once; the first match is reported, with via for a principal.",
		RUNTIME,
		"function attribution",
	),
	c(
		"C22",
		"Facts resolve own properties of plain objects under subject, resource or context; subject and resource type and id are reserved; arrays and scalars are not traversed; an unresolved fact is unknown.",
		CONDITIONS,
		"export function createFactReader",
	),
	c(
		"C23",
		"all is false on any false child, any is true on any true child, none is false on any true child, not negates; otherwise an unknown child makes the result unknown.",
		CONDITIONS,
		"function evaluateLogical",
	),
	c(
		"C24",
		"equals is structural equality: === for scalars, ordered equal-length arrays, objects with the same key sets in any order; notEquals is its negation.",
		CONDITIONS,
		"function equalValues",
	),
	c(
		"C25",
		"oneOf and noneOf test structural membership; a dynamic operand that is not a non-empty array is unknown.",
		CONDITIONS,
		"oneOf: {",
	),
	c(
		"C26",
		"contains tests array membership (including an empty-string element) or a non-empty substring; an empty string needle and other types are unknown.",
		CONDITIONS,
		"contains: {",
	),
	c(
		"C27",
		"containsAll tests that every expected element is structurally present; a non-array or empty operand is unknown.",
		CONDITIONS,
		"function containsAll",
	),
	c(
		"C28",
		"sizeEquals compares array length or string length in code units with a non-negative integer; anything else is unknown.",
		CONDITIONS,
		"sizeEquals: {",
	),
	c(
		"C29",
		"startsWith and endsWith need a string fact and a non-empty string operand; otherwise unknown.",
		CONDITIONS,
		"startsWith: {",
	),
	c(
		"C30",
		"Ordering operators compare two numbers or two strings (by code unit); mixed or other types are unknown.",
		CONDITIONS,
		"function orderedResult",
	),
	c(
		"C31",
		"exists tests presence and defaults to true; exists false is true for an absent fact.",
		CONDITIONS,
		"function evaluateLeaf",
	),
	c(
		"C32",
		"A present null is a value; a missing fact is unknown; null where Core expects a structure or optional slot is invalid, not omitted.",
		CONDITIONS,
		"function read(",
	),
	c(
		"C33",
		"canonicalPolicyJson is the compiled snapshot without version, keys sorted by code unit, arrays in order, scalars as JSON.stringify writes them, no whitespace.",
		"src/internal/canonical.ts",
		"export function canonicalPolicyJson",
	),
	c(
		"C34",
		"The decision codes are ALLOWED (allowed true) and INVALID_REQUEST, INVALID_SUBJECT, INVALID_ASSIGNMENT, UNKNOWN_ROLE, RESOURCE_MISMATCH, EXPLICIT_DENY, NOT_GRANTED (allowed false).",
		"src/types.ts",
		"export type DecisionCode",
	),
	c(
		"C35",
		"An unexpected throw during evaluation is reported to onInternalError and returned as INVALID_REQUEST.",
		RUNTIME,
		"function reportEvaluationFault",
		"Unreachable through admitted inputs on the pinned Core; W19 makes any occurrence a run failure, checked with an injected faulty Core.",
	),
	c(
		"C36",
		"Extra inner members are Core's to reject: policy (policy_rejected), binding and request (INVALID_REQUEST), resource and ref (RESOURCE_MISMATCH), assignment and scope (INVALID_ASSIGNMENT), subject (INVALID_SUBJECT).",
		RUNTIME,
		"function hasOnlyKeys",
	),
	c(
		"C37",
		"__proto__, constructor and prototype keys are refused by Core's snapshot wherever they appear, with that location's outcome.",
		INPUT,
		"export function shallowDataRecord",
	),
	c(
		"C38",
		"Non-finite numbers are refused by Core's snapshot wherever they appear, with that location's outcome.",
		INPUT,
		"numbers must be finite",
	),
];

export const SNAPSHOT_PROFILES: readonly SnapshotProfileRow[] = [
	{
		profile: "RUNTIME_SNAPSHOT",
		array: 128,
		depth: 16,
		keys: 64,
		nodes: 1024,
		locations: ["principals", "context", "condition literal"],
		vectors: [
			"lim-keys-64",
			"lim-keys-65",
			"lim-array-128",
			"lim-array-129",
			"lim-nodes-1024",
			"lim-nodes-1025",
			"lim-depth-context-16",
			"lim-depth-context-17",
			"lim-depth-literal-16",
			"lim-depth-literal-17",
			"lim-literal-array-128",
			"lim-literal-array-129",
			"lim-literal-keys-65",
			"lim-literal-nodes-1025",
		],
		notes: "Depth counts the snapshotted root as 0. A context fact can have 16 segments.",
	},
	{
		profile: "FACT_ENVELOPE_SNAPSHOT",
		array: 128,
		depth: 17,
		keys: 64,
		nodes: 1024,
		locations: ["subject", "resource"],
		vectors: [
			"lim-depth-resource-16",
			"lim-depth-resource-17",
			"lim-depth-subject-16",
			"lim-depth-subject-17",
		],
		notes:
			"The attributes wrapper adds one level above the 16 fact segments. The entire envelope shares one node budget.",
	},
	{
		profile: "ASSIGNMENT_SNAPSHOT",
		array: 256,
		depth: 16,
		keys: 64,
		nodes: 4096,
		locations: ["assignments"],
		vectors: ["lim-assignments-256", "lim-assignments-257"],
		notes:
			"Valid assignments are four levels deep with three keys and ten nodes each, so depth, keys and nodes are never the first failure for a valid shape; every over-budget collection is also invalid with the same code.",
	},
	{
		profile: "POLICY_SNAPSHOT",
		array: 4096,
		depth: 54,
		keys: 129,
		nodes: 32768,
		locations: ["policy"],
		vectors: [
			"w-depth-deepest-core",
			"lim-depth-policy-55",
			"lim-policy-nodes-32768",
			"lim-policy-nodes-32769",
			"lim-roles-128",
			"lim-resources-128",
			"lim-rules-256",
		],
		notes:
			"Depth 54 is reached by the deepest valid policy; any deeper policy also breaks the condition-depth or literal-depth limit. Keys 129 and array 4,096 are above every semantic count limit, so only their lower sides (128 roles or resources, 256 rules) are observable. Nodes 32,768 is observable on both sides. Distinct from the contract container depth of W4.",
	},
];

export const MAX_COVERAGE: readonly MaxCoverageRow[] = [
	{
		entry: "string",
		value: 512,
		status: "observable",
		accepted: ["op-size-512-units-ga", "lim-string-literal-512", "lim-version-512"],
		rejected: [
			"lim-string-513-context",
			"lim-string-514-context",
			"lim-string-513-resource",
			"lim-string-514-subject",
			"lim-string-literal-513",
			"lim-version-513",
		],
		notes:
			"Counted in UTF-16 code units: 256 non-BMP characters (512 units) pass; 513 units (256 non-BMP + 1) and 514 units (257 non-BMP) fail.",
	},
	{
		entry: "permission",
		value: 257,
		status: "lower-bound-only",
		accepted: ["lim-permission-257"],
		rejected: [],
		notes:
			"A 257-character permission of two 128-character names is valid. Any longer spelling also breaks the 128-character name grammar, so the upper side cannot isolate this limit; lowering it to 256 is caught by lim-permission-257.",
	},
	{
		entry: "id",
		value: 128,
		status: "observable",
		accepted: ["lim-id-128", "lim-id-resource-128"],
		rejected: ["lim-id-129", "lim-id-130", "lim-id-resource-129"],
		notes: "Code units: 64 non-BMP characters pass; 129 units (64 non-BMP + 1) and 130 units fail.",
	},
	{
		entry: "keys",
		value: 64,
		status: "observable",
		accepted: ["lim-keys-64"],
		rejected: ["lim-keys-65", "lim-literal-keys-65"],
		notes:
			"Runtime and literal objects; the binding and request envelopes have fewer allowed keys.",
	},
	{
		entry: "array",
		value: 128,
		status: "observable",
		accepted: ["lim-array-128", "lim-literal-array-128", "lim-actions-128"],
		rejected: ["lim-array-129", "lim-literal-array-129", "lim-actions-129"],
		notes: "Runtime arrays, literal arrays and resource actions.",
	},
	{
		entry: "depth",
		value: 16,
		status: "observable",
		accepted: [
			"lim-depth-context-16",
			"lim-depth-resource-17",
			"lim-depth-subject-17",
			"lim-depth-literal-16",
			"lim-condition-depth-16",
			"lim-fact-path-16",
			"lim-field-path-16",
		],
		rejected: [
			"lim-depth-context-17",
			"lim-depth-literal-17",
			"lim-condition-depth-17",
			"lim-fact-path-17",
			"lim-field-path-17",
		],
		notes: "Shared by snapshot depth, condition depth, fact-path and field-path segment counts.",
	},
	{
		entry: "nodes",
		value: 1024,
		status: "observable",
		accepted: ["lim-nodes-1024", "lim-policy-nodes-32768"],
		rejected: ["lim-nodes-1025", "lim-literal-nodes-1025"],
		notes: "lim-policy-nodes-32768 holds 1,024-node literals.",
	},
	{
		entry: "resourceDefinitions",
		value: 128,
		status: "observable",
		accepted: ["lim-resources-128"],
		rejected: ["lim-resources-129"],
		notes: "The policy snapshot key budget (129) lets 129 types reach this count check.",
	},
	{
		entry: "roleDefinitions",
		value: 128,
		status: "observable",
		accepted: ["lim-roles-128"],
		rejected: ["lim-roles-129"],
		notes: "As for resourceDefinitions.",
	},
	{
		entry: "rules",
		value: 256,
		status: "observable",
		accepted: ["lim-rules-256"],
		rejected: ["lim-rules-257"],
		notes: "Direct rules in one role.",
	},
	{
		entry: "totalRules",
		value: 4096,
		status: "observable",
		accepted: ["lim-total-rules-4096"],
		rejected: ["lim-total-rules-4097"],
		notes:
			"Direct rules across roles; also POLICY_SNAPSHOT.array and, times 8, POLICY_SNAPSHOT.nodes.",
	},
	{
		entry: "assignments",
		value: 256,
		status: "observable",
		accepted: ["lim-assignments-256"],
		rejected: ["lim-assignments-257"],
		notes:
			"ASSIGNMENT_SNAPSHOT.array equals this value, so 257 entries fail at the snapshot before the length check, with the same code.",
	},
	{
		entry: "principals",
		value: 64,
		status: "observable",
		accepted: ["lim-principals-64"],
		rejected: ["lim-principals-65"],
		notes: "MAX_PRINCIPALS.",
	},
	{
		entry: "assignmentNodes",
		value: 4096,
		status: "lower-bound-only",
		accepted: ["lim-assignments-256"],
		rejected: [],
		notes:
			"A valid collection has at most 1 + 10 x 256 = 2,561 nodes. Any collection above 4,096 nodes is also malformed, with the same INVALID_ASSIGNMENT. Only a value below 2,561 is observable (lim-assignments-256).",
	},
	{
		entry: "ancestry",
		value: 16,
		status: "observable",
		accepted: ["lim-ancestry-16"],
		rejected: ["lim-ancestry-17-policy", "lim-ancestry-17-resource"],
		notes:
			"The policy side is independent; a 17-ancestor resource would also fail the declared-parent walk, with the same code.",
	},
	{
		entry: "trace",
		value: 64,
		status: "unreachable",
		accepted: [],
		rejected: [],
		notes: "Applies only to explain(), which the contract excludes; check() builds no trace.",
	},
	{
		entry: "explanationNodes",
		value: 256,
		status: "unreachable",
		accepted: [],
		rejected: [],
		notes: "Applies only to explain() with condition detail, which the contract excludes.",
	},
	{
		entry: "fields",
		value: 64,
		status: "observable",
		accepted: ["lim-fields-64"],
		rejected: ["lim-fields-65"],
		notes: "Field patterns per rule.",
	},
	{
		entry: "conditionNodes",
		value: 256,
		status: "observable",
		accepted: ["lim-condition-nodes-256"],
		rejected: ["lim-condition-nodes-257"],
		notes:
			"The separate 256-child cap on one logical node is not independent: 257 children are also 258 nodes.",
	},
	{
		entry: "compiledWeight",
		value: 16384,
		status: "observable",
		accepted: ["lim-weight-16384"],
		rejected: ["lim-weight-16385"],
		notes: "Summed effective rules over all roles.",
	},
	{
		entry: "compiledRulesPerRole",
		value: 4096,
		status: "lower-bound-only",
		accepted: ["lim-total-rules-4096"],
		rejected: [],
		notes:
			"Effective rules are deduplicated by direct-rule id, so one role's closure can never exceed the direct-rule total that TOO_MANY_RULES caps at 4,096. The threshold value itself is reached (lim-total-rules-4096 compiles one role with exactly 4,096 effective rules); only exceeding it is prevented, by totalRules. The source comment in compileRoleClosures calls the limit unreachable; it means it cannot be exceeded.",
	},
];

export const UNOBSERVABLE: readonly UnobservableRow[] = [
	{
		id: "u-binding-keys-vs-context",
		stages: ["binding keys", "context"],
		projected: "INVALID_REQUEST",
		reason: "Both stages deny INVALID_REQUEST; the projection cannot show which ran first.",
	},
	{
		id: "u-context-vs-request",
		stages: ["context", "request shape"],
		projected: "INVALID_REQUEST",
		reason: "Same code; only the reason text differs, and reason is excluded.",
	},
	{
		id: "u-request-shape-vs-declared",
		stages: ["request shape, permission grammar and field", "declared permission"],
		projected: "INVALID_REQUEST",
		reason: "Same code.",
	},
	{
		id: "u-subject-vs-principals",
		stages: ["subject", "principals"],
		projected: "INVALID_SUBJECT",
		reason: "Same code; their order is fixed by C10 but not observable.",
	},
	{
		id: "u-principal-checks",
		stages: ["principal snapshot", "principal shape", "repeats subject", "duplicates"],
		projected: "INVALID_SUBJECT",
		reason: "Same code.",
	},
	{
		id: "u-assignment-snapshot-vs-shape",
		stages: ["assignment snapshot", "assignment shape"],
		projected: "INVALID_ASSIGNMENT",
		reason: "Same code.",
	},
	{
		id: "u-assignment-shape-vs-scope",
		stages: ["assignment shape at bind", "role/scope mismatch at check"],
		projected: "INVALID_ASSIGNMENT",
		reason:
			"Same code when the request is valid; their separation is observable only through an interleaved request failure (p-assignment-shape-over-request, p-request-over-scope-mismatch).",
	},
	{
		id: "u-unknown-role-index",
		stages: ["first unknown role", "later unknown role"],
		projected: "UNKNOWN_ROLE",
		reason: "The index appears only in the reason text.",
	},
	{
		id: "u-resource-checks",
		stages: ["resource snapshot", "resource shape", "permission type", "declared ancestry"],
		projected: "RESOURCE_MISMATCH",
		reason: "Same code.",
	},
	{
		id: "u-policy-validation-order",
		stages: [
			"policy snapshot",
			"policy envelope",
			"resources",
			"roles",
			"rules",
			"conditions",
			"role closures",
		],
		projected: "policy_rejected",
		reason: "policy_rejected carries no subcode in v1 (W15).",
	},
	{
		id: "u-policy-depth-55",
		stages: ["POLICY_SNAPSHOT depth", "condition depth", "literal depth"],
		projected: "policy_rejected",
		reason: "Every policy deeper than 54 also breaks a condition or literal limit.",
	},
	{
		id: "u-envelope-checks",
		stages: ["member set", "contract identifier", "inner member types", "request.resource"],
		projected: "envelope",
		reason: "All are the one envelope class.",
	},
];
