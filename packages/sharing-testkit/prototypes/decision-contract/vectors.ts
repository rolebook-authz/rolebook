import type { DecisionCode } from "@rolebook/core";
import {
	DECISION_CONTRACT_ID,
	type JsonObject,
	MAX_WIRE_BYTES,
	type WireRejectionClass,
} from "./decoder.js";
import { type MatchedProjection, sha256Hex } from "./evaluate.js";
import { type Expectation, PROBE_DECISIONS, type ProbeTruth, VALUE_OPERATORS } from "./manifest.js";
import {
	ACTUAL_SAMPLES,
	JSON_TYPES,
	LITERAL_ACCEPTS,
	LITERAL_SAMPLES,
	MISSING_TRUTH,
	matrixTruth,
	OPERAND_OPERATORS,
	operandSample,
	type ValueOperatorName,
} from "./matrix.js";

/**
 * ROLEBOOK-72 vector source. Every expectation below is authored from the contract statements
 * (docs/decision-contract/CONTRACT_V1.md); none is computed by running Core. Generation only builds
 * input bytes, digests and derived tags. Probe decisions follow the R22 truth table.
 */
export interface VectorSource {
	readonly id: string;
	readonly wire: Uint8Array;
	readonly statements: readonly string[];
	readonly claim: string;
	readonly tags: readonly string[];
	readonly expect: Expectation;
}

export interface ProbeSource {
	readonly id: string;
	readonly truth: ProbeTruth;
	readonly guardedAllow: string;
	readonly guardedDeny: string;
}

type Value = unknown;
type Facts = {
	readonly resource?: JsonObject;
	readonly context?: JsonObject;
	readonly subject?: JsonObject;
};

const encoder = new TextEncoder();
const rawTexts = new Map<string, string>();

/** A placeholder whose JSON spelling is replaced by `text` verbatim (numbers, escapes, keys). */
export function raw(text: string): string {
	const marker = `@@raw:${rawTexts.size}@@`;
	rawTexts.set(marker, text);
	return marker;
}

/** Serialize with JSON.stringify, then substitute raw spellings. Output is valid UTF-16 text. */
export function jsonText(value: Value): string {
	return JSON.stringify(value).replace(/"(@@raw:\d+@@)"/g, (_match, marker: string) => {
		const text = rawTexts.get(marker);
		if (text === undefined) throw new Error(`unknown raw marker ${marker}`);
		return text;
	});
}

export function bytesOf(...parts: readonly (string | readonly number[])[]): Uint8Array {
	const chunks = parts.map((part) =>
		typeof part === "string" ? encoder.encode(part) : Uint8Array.from(part),
	);
	const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Replace the first UTF-8 occurrence of the ASCII `marker` with raw `replacement` bytes. */
export function spliceBytes(
	text: string,
	marker: string,
	replacement: readonly number[],
): Uint8Array {
	const index = text.indexOf(marker);
	if (index < 0) throw new Error(`marker ${marker} not found`);
	return bytesOf(text.slice(0, index), replacement, text.slice(index + marker.length));
}

export function nest(levels: number, leaf: Value): Value {
	let value = leaf;
	for (let index = 0; index < levels; index += 1) value = { a: value };
	return value;
}

export function nestedArrays(levels: number): string {
	return `${"[".repeat(levels)}${"]".repeat(levels)}`;
}

/** A literal array-of-arrays with exactly `nodes` snapshot nodes (1 <= nodes). */
export function literalWithNodes(nodes: number): Value {
	if (nodes === 1) return 0;
	const outer: unknown[] = [];
	let remaining = nodes - 1;
	while (remaining > 0) {
		const size = Math.min(remaining, 128);
		outer.push(Array.from({ length: size - 1 }, () => 0));
		remaining -= size;
	}
	return outer;
}

// Non-ASCII characters are built from code points so the source stays ASCII and unambiguous.
const EMOJI = String.fromCodePoint(0x1f600);
const FULLWIDTH_TILDE = String.fromCharCode(0xff5e);
const E_ACUTE = String.fromCharCode(0xe9);
const E_COMBINING_ACUTE = `e${String.fromCharCode(0x301)}`;
const BOM_CHARACTER = String.fromCharCode(0xfeff);
const NO_BREAK_SPACE = String.fromCharCode(0xa0);
/** JSON.stringify of quote, backslash, slash, \b \f \n \r \t, U+0001, U+001F, DEL and U+2028. */
const ESCAPES_CANONICAL = `"\\"\\\\/\\b\\f\\n\\r\\t\\u0001\\u001f${String.fromCharCode(0x7f, 0x2028)}"`;
export const CONTRACT = DECISION_CONTRACT_ID;
const RESOURCES = {
	org: { actions: ["read"] },
	ws: { parent: "org", actions: ["read", "update"] },
	doc: { parent: "ws", actions: ["read", "update", "delete"] },
};
const ALICE = { type: "user", id: "alice" };
const DOC = { type: "doc", id: "d1" };
const WS = { type: "ws", id: "w1" };
const ANCESTORS = [WS, { type: "org", id: "o1" }];
const ALLOW_READ = { effect: "allow", permission: "doc:read" };
const DENY_READ = { effect: "deny", permission: "doc:read" };
const T = { fact: "resource.t", operator: "equals", value: true };
const F = { fact: "resource.t", operator: "equals", value: false };
const U = { fact: "resource.missing", operator: "equals", value: 1 };
const TRUTH_FACTS = { t: true };

function policy(roles: JsonObject, resources: JsonObject = RESOURCES): JsonObject {
	return { version: "1.0", resources, roles };
}

function role(rules: readonly Value[], extra: JsonObject = {}): JsonObject {
	return { scope: "doc", rules, ...extra };
}

function assignment(
	roleName: string,
	scope: JsonObject = DOC,
	appliesTo = "self",
	subject: JsonObject = ALICE,
): JsonObject {
	return { subject, role: roleName, scope: { resource: scope, appliesTo } };
}

function resource(attributes: JsonObject = {}, ref: JsonObject = DOC): JsonObject {
	return { ref, ancestors: ANCESTORS, attributes };
}

interface CheckSpec {
	readonly policy?: JsonObject;
	readonly roles?: JsonObject;
	readonly binding?: JsonObject;
	readonly assignments?: readonly Value[];
	readonly bindingExtra?: JsonObject;
	readonly resource?: JsonObject;
	readonly attributes?: JsonObject;
	readonly request?: JsonObject;
	readonly permission?: string;
}

function check(spec: CheckSpec = {}): JsonObject {
	return {
		contract: CONTRACT,
		policy: spec.policy ?? policy(spec.roles ?? { r: role([ALLOW_READ]) }),
		binding: spec.binding ?? {
			subject: ALICE,
			assignments: spec.assignments ?? [assignment("r")],
			...spec.bindingExtra,
		},
		resource: spec.resource ?? resource(spec.attributes),
		request: spec.request ?? { permission: spec.permission ?? "doc:read" },
	};
}

function policyEnvelope(policyValue: Value): JsonObject {
	return { contract: CONTRACT, policy: policyValue };
}

function decision(code: DecisionCode, matched?: MatchedProjection | null): Expectation {
	const base = { outcome: "decision", allowed: code === "ALLOWED", code } as const;
	return matched === undefined ? base : { ...base, matched };
}

const REJECTED: Expectation = { outcome: "policy_rejected" };

function wire(rejection: WireRejectionClass): Expectation {
	return { outcome: "wire_rejected", class: rejection };
}

function canonical(json: string): Expectation {
	return { outcome: "canonical", json, sha256: sha256Hex(json) };
}

function allowMatch(
	roleName: string,
	permission = "doc:read",
	via?: JsonObject,
): MatchedProjection {
	const base = { effect: "allow", role: roleName, permission } as const;
	return via === undefined
		? base
		: { ...base, via: { type: String(via.type), id: String(via.id) } };
}

function denyMatch(roleName: string, permission = "doc:read", via?: JsonObject): MatchedProjection {
	const base = { effect: "deny", role: roleName, permission } as const;
	return via === undefined
		? base
		: { ...base, via: { type: String(via.type), id: String(via.id) } };
}

class VectorBook {
	readonly vectors: VectorSource[];
	readonly probes: ProbeSource[];

	constructor() {
		this.vectors = [];
		this.probes = [];
	}

	add(
		id: string,
		statements: readonly string[],
		claim: string,
		input: Value,
		expect: Expectation,
		tags: readonly string[] = [],
	): void {
		const wireBytes = input instanceof Uint8Array ? input : encoder.encode(jsonText(input));
		const wireTag = expect.outcome === "wire_rejected" ? [`wire:${expect.class}`] : [];
		this.vectors.push({
			id,
			wire: wireBytes,
			statements,
			claim,
			tags: [...wireTag, ...tags],
			expect,
		});
	}

	/** R22 paired probe: a condition-guarded allow, and an unconditional allow with a guarded deny. */
	probe(
		id: string,
		statements: readonly string[],
		claim: string,
		where: Value,
		facts: Facts,
		truth: ProbeTruth,
		tags: readonly string[] = [],
	): void {
		const subject = facts.subject === undefined ? ALICE : { ...ALICE, attributes: facts.subject };
		const binding = {
			subject,
			assignments: [assignment("r")],
			...(facts.context === undefined ? {} : { context: facts.context }),
		};
		const [allowCode, denyCode] = PROBE_DECISIONS[truth];
		const allowRule = { effect: "allow", permission: "doc:read", where };
		const denyRule = { effect: "deny", permission: "doc:read", where };
		const all = [...statements, "C20"];
		const probeTags = [`probe:${truth}`, ...tags];
		const guarded = (rules: readonly Value[]) =>
			check({ roles: { r: role(rules) }, binding, attributes: facts.resource ?? {} });
		this.add(
			`${id}-ga`,
			all,
			`${claim} (guarded allow)`,
			guarded([allowRule]),
			decision(allowCode),
			probeTags,
		);
		this.add(
			`${id}-gd`,
			all,
			`${claim} (guarded deny)`,
			guarded([ALLOW_READ, denyRule]),
			decision(denyCode),
			probeTags,
		);
		this.probes.push({ id, truth, guardedAllow: `${id}-ga`, guardedDeny: `${id}-gd` });
	}
}

function leaf(fact: string, operator: string, value?: Value): JsonObject {
	return value === undefined ? { fact, operator } : { fact, operator, value };
}

function wireVectors(book: VectorBook): void {
	const ok = jsonText(check());
	const allowed = decision("ALLOWED");
	const contextRaw = (text: string) => check({ bindingExtra: { context: { x: raw(text) } } });
	book.add(
		"w-admit-baseline",
		["W8", "W13", "W16"],
		"A well-formed check envelope reaches Core.",
		check(),
		allowed,
	);
	book.add(
		"w-whitespace-around",
		["W3"],
		"Leading and trailing JSON whitespace is admitted.",
		bytesOf("\n\t \r", ok, " \r\n\t"),
		allowed,
	);
	const pad = (target: number, prefix: readonly number[] = []) =>
		bytesOf(prefix, ok, " ".repeat(target - prefix.length - encoder.encode(ok).byteLength));
	book.add(
		"w-size-exact",
		["W1"],
		"Exactly 1,048,576 bytes are admitted.",
		pad(MAX_WIRE_BYTES),
		allowed,
		["boundary:exact"],
	);
	book.add(
		"w-size-one-past",
		["W1"],
		"1,048,577 bytes are too_large.",
		pad(MAX_WIRE_BYTES + 1),
		wire("too_large"),
		["boundary:one-past"],
	);
	const oversizedBad = bytesOf(
		[0xef, 0xbb, 0xbf],
		ok,
		[0xff],
		" ".repeat(MAX_WIRE_BYTES - 3 - ok.length),
	);
	book.add(
		"w-size-over-encoding",
		["W1", "W6"],
		"too_large precedes encoding, syntax and every later class.",
		oversizedBad,
		wire("too_large"),
		["precedence:wire"],
	);
	book.add(
		"w-enc-bom",
		["W2"],
		"A leading UTF-8 BOM is an encoding rejection.",
		bytesOf([0xef, 0xbb, 0xbf], ok),
		wire("encoding"),
	);
	book.add(
		"w-enc-utf16-bom",
		["W2"],
		"UTF-16 byte-order marks are not UTF-8.",
		bytesOf([0xff, 0xfe], ok),
		wire("encoding"),
	);
	const marked = jsonText(check({ bindingExtra: { context: { s: "MARK" } } }));
	book.add(
		"w-enc-invalid-byte",
		["W2"],
		"A 0xFF byte inside a string is invalid UTF-8.",
		spliceBytes(marked, "MARK", [0xff]),
		wire("encoding"),
	);
	book.add(
		"w-enc-overlong",
		["W2"],
		"An overlong encoding is invalid UTF-8.",
		spliceBytes(marked, "MARK", [0xc0, 0xaf]),
		wire("encoding"),
	);
	book.add(
		"w-enc-encoded-surrogate",
		["W2", "H5"],
		"A UTF-8-encoded surrogate (ED A0 80) is invalid UTF-8; only \\u escapes may denote one.",
		spliceBytes(marked, "MARK", [0xed, 0xa0, 0x80]),
		wire("encoding"),
	);
	book.add(
		"w-enc-above-max",
		["W2"],
		"A code point above U+10FFFF is invalid UTF-8.",
		spliceBytes(marked, "MARK", [0xf4, 0x90, 0x80, 0x80]),
		wire("encoding"),
	);
	book.add(
		"w-enc-lone-continuation",
		["W2"],
		"A lone continuation byte is invalid UTF-8.",
		spliceBytes(marked, "MARK", [0x80]),
		wire("encoding"),
	);
	book.add(
		"w-enc-truncated-end",
		["W2", "W6"],
		"A truncated multi-byte sequence at the end is encoding, not syntax.",
		bytesOf(ok, [0xe2, 0x82]),
		wire("encoding"),
		["precedence:wire"],
	);
	book.add(
		"w-enc-over-syntax",
		["W2", "W6"],
		"Invalid UTF-8 in otherwise broken JSON is still encoding.",
		bytesOf("{", [0xff]),
		wire("encoding"),
		["precedence:wire"],
	);
	book.add(
		"w-enc-feff-inside-string",
		["W2", "H5"],
		"U+FEFF inside a string is data, not a BOM.",
		check({ bindingExtra: { context: { s: BOM_CHARACTER } } }),
		allowed,
	);
	book.add(
		"w-syn-empty",
		["W3"],
		"Zero bytes are not a JSON text.",
		new Uint8Array(0),
		wire("syntax"),
	);
	book.add(
		"w-syn-whitespace-only",
		["W3"],
		"Whitespace alone is not a JSON text.",
		bytesOf(" \n"),
		wire("syntax"),
	);
	book.add(
		"w-syn-trailing-garbage",
		["W3"],
		"Non-whitespace after the root value is syntax.",
		bytesOf(ok, "x"),
		wire("syntax"),
	);
	book.add(
		"w-syn-trailing-value",
		["W3"],
		"A second JSON value after the root is syntax.",
		bytesOf(ok, " {}"),
		wire("syntax"),
	);
	book.add(
		"w-syn-trailing-comma-object",
		["W3"],
		"A trailing comma in an object is syntax.",
		bytesOf(ok.slice(0, -1), ",}"),
		wire("syntax"),
	);
	const syntaxCases: readonly [string, string, string][] = [
		["w-syn-trailing-comma-array", "[1,]", "A trailing comma in an array is syntax."],
		["w-syn-single-quote", "'a'", "Single-quoted strings are syntax."],
		["w-syn-nan", "NaN", "NaN is not a JSON number."],
		["w-syn-infinity", "Infinity", "Infinity is not a JSON number."],
		["w-syn-leading-zero", "01", "A leading zero is syntax."],
		["w-syn-plus", "+1", "A leading plus sign is syntax."],
		["w-syn-leading-dot", ".5", "A number must start with a digit or minus."],
		["w-syn-trailing-dot", "1.", "A fraction needs a digit."],
		["w-syn-empty-exponent", "1e", "An exponent needs a digit."],
		["w-syn-minus-only", "-", "A lone minus is syntax."],
		["w-syn-hex", "0x10", "Hexadecimal numbers are syntax."],
		["w-syn-control-char", '"a\u0001b"', "An unescaped control character in a string is syntax."],
		["w-syn-raw-newline", '"a\nb"', "An unescaped newline in a string is syntax."],
		["w-syn-bad-escape", '"\\x41"', "An unknown escape is syntax."],
		["w-syn-short-unicode", '"\\u12"', "A short \\u escape is syntax."],
		["w-syn-bad-unicode-hex", '"\\u12G4"', "A non-hex \\u escape is syntax."],
		["w-syn-mismatched-close", "[1}", "A mismatched closing bracket is syntax."],
		["w-syn-bare-key", "{a:1}", "An unquoted member name is syntax."],
		["w-syn-missing-colon", '{"a" 1}', "A member without a colon is syntax."],
		["w-syn-missing-comma", "[1 2]", "Array elements need commas."],
		["w-syn-literal-typo", "tru", "A misspelt literal is syntax."],
		["w-syn-literal-case", "True", "Literals are case-sensitive."],
		["w-syn-comment", "/* c */ 1", "Comments are syntax."],
	];
	for (const [id, text, claim] of syntaxCases)
		book.add(id, ["W3"], claim, contextRaw(text), wire("syntax"));
	book.add(
		"w-syn-truncated",
		["W3"],
		"A truncated document is syntax.",
		bytesOf(ok.slice(0, -1)),
		wire("syntax"),
	);
	book.add(
		"w-syn-unterminated-string",
		["W3"],
		"An unterminated string is syntax.",
		bytesOf('{"contract":"rolebook'),
		wire("syntax"),
	);
	book.add(
		"w-syn-formfeed",
		["W3"],
		"Form feed is not JSON whitespace.",
		bytesOf("\f", ok),
		wire("syntax"),
	);
	book.add(
		"w-syn-nbsp",
		["W3"],
		"U+00A0 is not JSON whitespace.",
		bytesOf(NO_BREAK_SPACE, ok),
		wire("syntax"),
	);
	book.add(
		"w-syn-midstream-feff",
		["W2", "W3"],
		"U+FEFF between tokens is syntax, not a BOM.",
		bytesOf(ok.replace('{"contract"', `{${BOM_CHARACTER}"contract"`)),
		wire("syntax"),
	);
	const deep = (levels: number) =>
		check({ bindingExtra: { context: { x: raw(nestedArrays(levels)) } } });
	book.add(
		"w-syn-after-depth",
		["W3", "W6", "W7"],
		"A later syntax error outranks an earlier depth violation.",
		bytesOf(jsonText(deep(126)), "x"),
		wire("syntax"),
		["precedence:wire"],
	);
	const duplicateFirst = ok.replace(
		'{"subject":',
		'{"subject":{"type":"user","id":"alice"},"subject":',
	);
	book.add(
		"w-syn-after-duplicate",
		["W3", "W6", "W7"],
		"A later syntax error outranks an earlier duplicate.",
		bytesOf(duplicateFirst, ","),
		wire("syntax"),
		["precedence:wire"],
	);
	book.add(
		"w-depth-exact",
		["W4"],
		"128 container levels are admitted; Core then refuses the over-deep context.",
		deep(125),
		decision("INVALID_REQUEST"),
		["boundary:exact"],
	);
	book.add(
		"w-depth-one-past",
		["W4"],
		"129 container levels are too_deep.",
		deep(126),
		wire("too_deep"),
		["boundary:one-past"],
	);
	book.add(
		"w-depth-root-arrays",
		["W4", "W6"],
		"too_deep precedes envelope for a non-object root.",
		bytesOf(nestedArrays(129)),
		wire("too_deep"),
		["precedence:wire"],
	);
	book.add(
		"w-depth-root-128-arrays",
		["W4", "W10"],
		"128 nested root arrays pass depth and fail the envelope.",
		bytesOf(nestedArrays(128)),
		wire("envelope"),
	);
	const deepThenDuplicate = jsonText(deep(126)).replace(
		'"request":{',
		'"request":{"field":"a","field":"b",',
	);
	book.add(
		"w-depth-then-duplicate",
		["W4", "W5", "W6"],
		"too_deep precedes a later duplicate.",
		bytesOf(deepThenDuplicate),
		wire("too_deep"),
		["precedence:wire"],
	);
	const duplicateThenDeep = jsonText(deep(126)).replace(
		'{"subject":',
		'{"subject":{"type":"user","id":"alice"},"subject":',
	);
	book.add(
		"w-duplicate-then-depth",
		["W4", "W5", "W6", "W7"],
		"too_deep precedes an earlier duplicate.",
		bytesOf(duplicateThenDeep),
		wire("too_deep"),
		["precedence:wire"],
	);
	const deepPolicy = check({
		roles: {
			r: role([{ ...ALLOW_READ, where: leaf("context.x", "equals", raw(nestedArrays(125))) }]),
		},
	});
	book.add(
		"w-depth-in-policy",
		["W4"],
		"Depth counts inside the policy member too.",
		deepPolicy,
		wire("too_deep"),
	);
	book.add(
		"w-depth-deepest-core",
		["W4", "C9", "C5"],
		"The deepest valid policy (snapshot depth 54, contract depth 56) fits the depth budget.",
		check({
			roles: { r: role([ALLOW_READ, { ...DENY_READ, where: deepestCondition(nest(16, [])) }]) },
		}),
		decision("EXPLICIT_DENY"),
		["limit:policy-depth", "boundary:exact"],
	);
	book.add(
		"w-dup-contract",
		["W5"],
		"A repeated envelope member is duplicate_key.",
		bytesOf(ok.replace('{"contract":', `{"contract":"${CONTRACT}","contract":`)),
		wire("duplicate_key"),
	);
	book.add(
		"w-dup-escaped",
		["W5", "H5"],
		"Names are compared after escape decoding.",
		bytesOf(ok.replace('{"permission":', '{"\\u0070ermission":"doc:update","permission":')),
		wire("duplicate_key"),
	);
	book.add(
		"w-dup-deep",
		["W5"],
		"Duplicates are found at any depth.",
		bytesOf(
			jsonText(check({ bindingExtra: { context: { a: { b: { c: raw('{"d":1,"d":1}') } } } } })),
		),
		wire("duplicate_key"),
	);
	book.add(
		"w-dup-over-envelope",
		["W5", "W6"],
		"duplicate_key precedes envelope.",
		bytesOf(ok.replace(`{"contract":"${CONTRACT}"`, '{"contract":"x","contract":"y"')),
		wire("duplicate_key"),
		["precedence:wire"],
	);
	book.add(
		"w-dup-sibling-objects",
		["W5"],
		"Equal names in different objects are not duplicates.",
		check({ bindingExtra: { context: { xs: [{ a: 1 }, { a: 2 }] } } }),
		allowed,
	);
	book.add(
		"w-dup-case-distinct",
		["W5", "H5"],
		"Names differing only in case are distinct.",
		check({ bindingExtra: { context: { a: 1, A: 2 } } }),
		allowed,
	);
	book.add(
		"w-env-root-array",
		["W10"],
		"An array root is not an envelope.",
		bytesOf("[]"),
		wire("envelope"),
	);
	book.add(
		"w-env-root-string",
		["W10"],
		"A string root is not an envelope.",
		bytesOf('"x"'),
		wire("envelope"),
	);
	book.add(
		"w-env-root-null",
		["W10"],
		"A null root is not an envelope.",
		bytesOf("null"),
		wire("envelope"),
	);
	const full = check();
	const without = (key: string): JsonObject =>
		Object.fromEntries(Object.entries(full).filter(([name]) => name !== key));
	book.add(
		"w-env-missing-contract",
		["W9", "W10"],
		"contract is required.",
		without("contract"),
		wire("envelope"),
	);
	book.add(
		"w-env-missing-request",
		["W10"],
		"A check envelope needs every member.",
		without("request"),
		wire("envelope"),
	);
	book.add(
		"w-env-unknown-version",
		["W9", "W21"],
		"An unknown contract version is refused.",
		{ ...full, contract: "rolebook/decision-contract/v2" },
		wire("envelope"),
	);
	book.add(
		"w-env-contract-case",
		["W9"],
		"The contract identifier is case-sensitive.",
		{ ...full, contract: "Rolebook/decision-contract/v1" },
		wire("envelope"),
	);
	book.add(
		"w-env-contract-number",
		["W9"],
		"The contract identifier must be a string.",
		{ ...full, contract: 1 },
		wire("envelope"),
	);
	book.add(
		"w-env-contract-escaped",
		["W9", "H5"],
		"An escaped spelling of the identifier is the same string.",
		bytesOf(ok.replace(`"${CONTRACT}"`, '"rolebook\\/decision-contract\\/v1"')),
		allowed,
	);
	book.add(
		"w-env-extra-member",
		["W10"],
		"Unknown envelope members are refused.",
		{ ...full, trace: {} },
		wire("envelope"),
	);
	book.add(
		"w-env-proto-member",
		["W10", "H6"],
		"__proto__ is an ordinary, unknown envelope member.",
		{ ...full, [raw('"__proto__"')]: {} },
		wire("envelope"),
	);
	book.add(
		"w-env-policy-array",
		["W10"],
		"policy must be an object.",
		{ ...full, policy: [] },
		wire("envelope"),
	);
	book.add(
		"w-env-binding-null",
		["W10"],
		"binding must be an object.",
		{ ...full, binding: null },
		wire("envelope"),
	);
	book.add(
		"w-env-resource-string",
		["W10"],
		"resource must be an object.",
		{ ...full, resource: "doc" },
		wire("envelope"),
	);
	book.add(
		"w-env-request-array",
		["W10"],
		"request must be an object.",
		{ ...full, request: [] },
		wire("envelope"),
	);
	book.add(
		"w-env-request-resource",
		["W11"],
		"request.resource is forbidden; the harness supplies it.",
		{ ...full, request: { permission: "doc:read", resource: resource() } },
		wire("envelope"),
	);
	book.add(
		"w-env-request-resource-null",
		["W11"],
		"request.resource is forbidden whatever its value.",
		{ ...full, request: { permission: "doc:read", resource: null } },
		wire("envelope"),
	);
	book.add(
		"w-env-policy-with-request",
		["W8", "W10"],
		"Mixed member sets are neither envelope.",
		{ contract: CONTRACT, policy: full.policy, request: full.request },
		wire("envelope"),
	);
	book.add(
		"w-env-policy-null",
		["W10"],
		"The policy envelope's policy must be an object.",
		{ contract: CONTRACT, policy: null },
		wire("envelope"),
	);
	book.add(
		"w-env-member-order",
		["W8"],
		"Envelope member order is free.",
		{
			request: full.request,
			resource: full.resource,
			binding: full.binding,
			policy: full.policy,
			contract: CONTRACT,
		},
		allowed,
	);
	book.add(
		"w-env-over-policy",
		["W6", "W12"],
		"An envelope refusal precedes an invalid policy; Core is not invoked.",
		{ ...full, policy: { roles: {} }, trace: {} },
		wire("envelope"),
		["precedence:wire"],
	);
	book.add(
		"w-env-over-binding",
		["W12"],
		"An envelope refusal is never a Core denial code.",
		{ ...full, binding: { subject: null }, extra: 1 },
		wire("envelope"),
	);
}

function deepestCondition(literal: Value): Value {
	let node: Value = leaf("context.x", "equals", literal);
	for (let index = 0; index < 16; index += 1) node = { all: [node] };
	return node;
}

function settlingVectors(book: VectorBook): void {
	const literalRule = (value: Value) => ({
		r: role([{ ...ALLOW_READ, where: leaf("resource.v", "equals", value) }]),
	});
	const sOverflow: readonly [string, string, CheckSpec, Expectation, string][] = [
		[
			"s-overflow-literal",
			"A policy literal 1e999 converts to Infinity; Core rejects the policy.",
			{ roles: literalRule(raw("1e999")) },
			REJECTED,
			"location:policy",
		],
		[
			"s-overflow-literal-negative",
			"-1e999 converts to -Infinity; Core rejects the policy.",
			{ roles: literalRule(raw("-1e999")) },
			REJECTED,
			"location:policy",
		],
		[
			"s-overflow-version",
			"A non-string version (1e999) is rejected by Core.",
			{ policy: { version: raw("1e999"), resources: RESOURCES, roles: { r: role([ALLOW_READ]) } } },
			REJECTED,
			"location:policy",
		],
		[
			"s-overflow-context",
			"Infinity in context denies INVALID_REQUEST.",
			{ bindingExtra: { context: { n: raw("1e999") } } },
			decision("INVALID_REQUEST"),
			"location:context",
		],
		[
			"s-overflow-resource",
			"Infinity in resource attributes denies RESOURCE_MISMATCH.",
			{ attributes: { n: raw("1e999") } },
			decision("RESOURCE_MISMATCH"),
			"location:resource",
		],
		[
			"s-overflow-subject",
			"Infinity in subject attributes denies INVALID_SUBJECT.",
			{
				binding: {
					subject: { ...ALICE, attributes: { n: raw("-1e999") } },
					assignments: [assignment("r")],
				},
			},
			decision("INVALID_SUBJECT"),
			"location:subject",
		],
		[
			"s-overflow-assignments",
			"Infinity inside assignments denies INVALID_ASSIGNMENT.",
			{ assignments: [raw("1e999")] },
			decision("INVALID_ASSIGNMENT"),
			"location:assignments",
		],
		[
			"s-overflow-principals",
			"Infinity inside principals denies INVALID_SUBJECT.",
			{ bindingExtra: { principals: [raw("-1e999")] } },
			decision("INVALID_SUBJECT"),
			"location:principals",
		],
		[
			"s-overflow-field",
			"An infinite field is not a field path: INVALID_REQUEST.",
			{ request: { permission: "doc:read", field: raw("1e999") } },
			decision("INVALID_REQUEST"),
			"location:request",
		],
	];
	for (const [id, claim, spec, expect, tag] of sOverflow)
		book.add(id, ["H2", "C38"], claim, check(spec), expect, ["settling:overflow", tag]);
	book.add(
		"s-overflow-canonical",
		["H2", "C38", "W14"],
		"Infinity in a canonicalized policy is a policy rejection.",
		policyEnvelope(policy(literalRule(raw("1e999")))),
		REJECTED,
		["settling:overflow", "location:policy"],
	);
	const idSubject = (id: string) => ({ type: "user", id });
	book.add(
		"s-lone-surrogate-id",
		["H5", "C11", "C17"],
		"An unpaired surrogate in an opaque id is preserved and compared by code unit.",
		check({
			binding: {
				subject: idSubject(raw('"\\ud800"')),
				assignments: [assignment("r", DOC, "self", idSubject(raw('"\\ud800"')))],
			},
		}),
		decision("ALLOWED"),
		["settling:lone-surrogate"],
	);
	book.add(
		"s-lone-surrogate-id-distinct",
		["H5", "C17"],
		"\\ud800 and \\udc00 are different ids.",
		check({
			binding: {
				subject: idSubject(raw('"\\ud800"')),
				assignments: [assignment("r", DOC, "self", idSubject(raw('"\\udc00"')))],
			},
		}),
		decision("NOT_GRANTED"),
		["settling:lone-surrogate"],
	);
	book.add(
		"s-lone-surrogate-key",
		["H5", "C37"],
		"An unpaired surrogate member name reaches Core, which rejects the unsafe key.",
		check({ bindingExtra: { context: { [raw('"\\ud800"')]: 1 } } }),
		decision("INVALID_REQUEST"),
		["settling:lone-surrogate"],
	);
	const proto = raw('"__proto__"');
	const unsafe: readonly [string, string, CheckSpec, Expectation][] = [
		[
			"s-proto-context",
			"__proto__ in context is an own key that Core rejects.",
			{ bindingExtra: { context: { [proto]: { x: 1 } } } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-proto-context-null",
			"__proto__: null stays an own key; it never changes the prototype.",
			{ bindingExtra: { context: { [raw('"__proto__"')]: null } } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-proto-context-scalar",
			"__proto__: 1 is kept, not dropped by a setter.",
			{ bindingExtra: { context: { [raw('"__proto__"')]: 1 } } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-constructor-context",
			"constructor in context is rejected by Core.",
			{ bindingExtra: { context: { constructor: 1 } } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-prototype-context",
			"prototype in context is rejected by Core.",
			{ bindingExtra: { context: { prototype: {} } } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-proto-resource",
			"__proto__ in resource attributes denies RESOURCE_MISMATCH.",
			{ attributes: { [raw('"__proto__"')]: 1 } },
			decision("RESOURCE_MISMATCH"),
		],
		[
			"s-proto-subject",
			"__proto__ in subject attributes denies INVALID_SUBJECT.",
			{
				binding: {
					subject: { ...ALICE, attributes: { [raw('"__proto__"')]: {} } },
					assignments: [assignment("r")],
				},
			},
			decision("INVALID_SUBJECT"),
		],
		[
			"s-constructor-binding",
			"constructor beside the binding members denies INVALID_REQUEST.",
			{ bindingExtra: { constructor: {} } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-proto-request",
			"__proto__ in the request denies INVALID_REQUEST.",
			{ request: { [raw('"__proto__"')]: 1, permission: "doc:read" } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-proto-assignment",
			"__proto__ inside an assignment denies INVALID_ASSIGNMENT.",
			{ assignments: [{ [raw('"__proto__"')]: {}, ...assignment("r") }] },
			decision("INVALID_ASSIGNMENT"),
		],
		[
			"s-proto-roles",
			"__proto__ as a role name rejects the policy.",
			{ roles: { [raw('"__proto__"')]: role([ALLOW_READ]), r: role([ALLOW_READ]) } },
			REJECTED,
		],
		[
			"s-proto-policy",
			"__proto__ beside the policy members rejects the policy.",
			{ policy: { [raw('"__proto__"')]: {}, ...policy({ r: role([ALLOW_READ]) }) } },
			REJECTED,
		],
		[
			"s-proto-literal",
			"__proto__ inside a condition literal rejects the policy.",
			{ roles: literalRule({ [raw('"__proto__"')]: 1 }) },
			REJECTED,
		],
	];
	for (const [id, claim, spec, expect] of unsafe)
		book.add(id, ["H6", "C37", "W22"], claim, check(spec), expect, ["settling:unsafe-key"]);
	book.add(
		"s-proto-canonical",
		["H6", "C37", "W14"],
		"__proto__ in a canonicalized policy is a policy rejection.",
		policyEnvelope(policy({ [raw('"__proto__"')]: role([ALLOW_READ]) })),
		REJECTED,
		["settling:unsafe-key"],
	);
	const extra: readonly [string, string, CheckSpec, Expectation][] = [
		[
			"s-extra-policy-member",
			"An extra policy member is Core's to reject.",
			{ policy: { ...policy({ r: role([ALLOW_READ]) }), description: "x" } },
			REJECTED,
		],
		[
			"s-extra-binding-member",
			"An extra binding member denies INVALID_REQUEST.",
			{ bindingExtra: { tenant: "t1" } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-extra-request-member",
			"An extra request member denies INVALID_REQUEST.",
			{ request: { permission: "doc:read", tenant: "t1" } },
			decision("INVALID_REQUEST"),
		],
		[
			"s-extra-resource-member",
			"An extra resource member denies RESOURCE_MISMATCH.",
			{ resource: { ...resource(), owner: "alice" } },
			decision("RESOURCE_MISMATCH"),
		],
		[
			"s-extra-ref-member",
			"An extra member in resource.ref denies RESOURCE_MISMATCH.",
			{ resource: resource({}, { ...DOC, kind: "x" }) },
			decision("RESOURCE_MISMATCH"),
		],
		[
			"s-extra-assignment-member",
			"An extra assignment member denies INVALID_ASSIGNMENT.",
			{ assignments: [{ ...assignment("r"), note: "x" }] },
			decision("INVALID_ASSIGNMENT"),
		],
		[
			"s-extra-scope-member",
			"An extra scope member denies INVALID_ASSIGNMENT.",
			{
				assignments: [
					{ subject: ALICE, role: "r", scope: { resource: DOC, appliesTo: "self", why: 1 } },
				],
			},
			decision("INVALID_ASSIGNMENT"),
		],
		[
			"s-extra-subject-member",
			"An extra subject member denies INVALID_SUBJECT.",
			{ binding: { subject: { ...ALICE, email: "a@x" }, assignments: [assignment("r")] } },
			decision("INVALID_SUBJECT"),
		],
	];
	for (const [id, claim, spec, expect] of extra)
		book.add(id, ["C36", "W10", "W22"], claim, check(spec), expect, ["settling:inner-member"]);
}

function validationVectors(book: VectorBook): void {
	const subject = (value: Value) => ({
		binding: { subject: value, assignments: [assignment("r")] },
	});
	const cases: readonly [string, readonly string[], string, CheckSpec, DecisionCode][] = [
		[
			"v-binding-missing-subject",
			["C10", "C11"],
			"A binding without subject denies INVALID_SUBJECT.",
			{ binding: { assignments: [assignment("r")] } },
			"INVALID_SUBJECT",
		],
		[
			"v-subject-type-grammar",
			["C11"],
			"Subject type must be a safe policy name.",
			subject({ type: "1user", id: "alice" }),
			"INVALID_SUBJECT",
		],
		[
			"v-subject-id-empty",
			["C11", "C34"],
			"Subject id must be non-empty.",
			subject({ type: "user", id: "" }),
			"INVALID_SUBJECT",
		],
		[
			"v-subject-id-number",
			["C11"],
			"Subject id must be a string.",
			subject({ type: "user", id: 7 }),
			"INVALID_SUBJECT",
		],
		[
			"v-subject-attributes-array",
			["C11"],
			"Subject attributes must be an object.",
			subject({ ...ALICE, attributes: [] }),
			"INVALID_SUBJECT",
		],
		[
			"v-subject-attributes-null",
			["C11", "C32"],
			"Subject attributes null is not omitted.",
			subject({ ...ALICE, attributes: null }),
			"INVALID_SUBJECT",
		],
		[
			"v-assignments-missing",
			["C13"],
			"A binding without assignments denies INVALID_ASSIGNMENT.",
			{ binding: { subject: ALICE } },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignments-null",
			["C13", "C32"],
			"assignments null denies INVALID_ASSIGNMENT.",
			{ binding: { subject: ALICE, assignments: null } },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignments-object",
			["C13"],
			"assignments must be an array.",
			{ binding: { subject: ALICE, assignments: {} } },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignment-applies-to",
			["C13", "C34"],
			"appliesTo must be self or descendants.",
			{ assignments: [assignment("r", DOC, "children")] },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignment-unknown-role",
			["C15", "C34"],
			"An assignment naming an unknown role denies UNKNOWN_ROLE.",
			{ assignments: [assignment("nobody")] },
			"UNKNOWN_ROLE",
		],
		[
			"v-assignment-scope-mismatch",
			["C15"],
			"A role assigned at the wrong scope type denies INVALID_ASSIGNMENT.",
			{ assignments: [assignment("r", WS)] },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignment-undeclared-scope",
			["C15"],
			"A scope of an undeclared type denies INVALID_ASSIGNMENT.",
			{ assignments: [assignment("r", { type: "page", id: "p1" })] },
			"INVALID_ASSIGNMENT",
		],
		[
			"v-assignment-other-subject",
			["C15", "C17"],
			"Every assignment is validated, even another subject's.",
			{
				assignments: [
					assignment("r"),
					assignment("nobody", DOC, "self", { type: "user", id: "bob" }),
				],
			},
			"UNKNOWN_ROLE",
		],
		[
			"v-principals-null",
			["C12", "C32"],
			"principals null is not omitted.",
			{ bindingExtra: { principals: null } },
			"INVALID_SUBJECT",
		],
		[
			"v-principals-duplicate",
			["C12"],
			"Duplicate principals deny INVALID_SUBJECT.",
			{
				bindingExtra: {
					principals: [
						{ type: "team", id: "t1" },
						{ type: "team", id: "t1" },
					],
				},
			},
			"INVALID_SUBJECT",
		],
		[
			"v-principals-subject",
			["C12"],
			"A principal may not repeat the subject.",
			{ bindingExtra: { principals: [ALICE] } },
			"INVALID_SUBJECT",
		],
		[
			"v-principals-malformed",
			["C12"],
			"A principal must be a reference.",
			{ bindingExtra: { principals: [{ type: "team" }] } },
			"INVALID_SUBJECT",
		],
		[
			"v-context-array",
			["C10"],
			"context must be an object.",
			{ bindingExtra: { context: [] } },
			"INVALID_REQUEST",
		],
		[
			"v-context-null",
			["C10", "C32"],
			"context null is not omitted.",
			{ bindingExtra: { context: null } },
			"INVALID_REQUEST",
		],
		[
			"v-request-wildcard",
			["C14", "C34"],
			"A request permission may not use a wildcard.",
			{ permission: "doc:*" },
			"INVALID_REQUEST",
		],
		[
			"v-request-undeclared",
			["C14"],
			"An undeclared action denies INVALID_REQUEST.",
			{ permission: "doc:share" },
			"INVALID_REQUEST",
		],
		[
			"v-request-no-colon",
			["C14"],
			"A permission needs resource:action.",
			{ permission: "docread" },
			"INVALID_REQUEST",
		],
		[
			"v-request-missing-permission",
			["C14"],
			"A request without permission denies INVALID_REQUEST.",
			{ request: {} },
			"INVALID_REQUEST",
		],
		[
			"v-request-field-null",
			["C14", "C32"],
			"field null is not omitted.",
			{ request: { permission: "doc:read", field: null } },
			"INVALID_REQUEST",
		],
		[
			"v-request-field-empty-segment",
			["C14"],
			"a..b is not a field path.",
			{ request: { permission: "doc:read", field: "a..b" } },
			"INVALID_REQUEST",
		],
		[
			"v-request-field-wildcard",
			["C14"],
			"Request fields may not be patterns.",
			{ request: { permission: "doc:read", field: "*" } },
			"INVALID_REQUEST",
		],
		[
			"v-resource-missing-attributes",
			["C16", "W22"],
			"The contract never defaults attributes: a missing member is RESOURCE_MISMATCH.",
			{ resource: { ref: DOC, ancestors: ANCESTORS } },
			"RESOURCE_MISMATCH",
		],
		[
			"v-resource-attributes-null",
			["C16", "C32"],
			"Resource attributes null denies RESOURCE_MISMATCH.",
			{ resource: { ref: DOC, ancestors: ANCESTORS, attributes: null } },
			"RESOURCE_MISMATCH",
		],
		[
			"v-resource-type-mismatch",
			["C16", "C34"],
			"The resource type must match the permission.",
			{ resource: resource({}, WS) },
			"RESOURCE_MISMATCH",
		],
		[
			"v-resource-ancestor-order",
			["C16"],
			"Ancestors run from parent to root.",
			{ resource: { ref: DOC, ancestors: [{ type: "org", id: "o1" }, WS], attributes: {} } },
			"RESOURCE_MISMATCH",
		],
		[
			"v-resource-ancestry-short",
			["C16"],
			"Ancestry must reach the root.",
			{ resource: { ref: DOC, ancestors: [WS], attributes: {} } },
			"RESOURCE_MISMATCH",
		],
		[
			"v-resource-id-empty",
			["C16"],
			"A resource id must be non-empty.",
			{ resource: resource({}, { type: "doc", id: "" }) },
			"RESOURCE_MISMATCH",
		],
	];
	for (const [id, statements, claim, spec, code] of cases)
		book.add(id, statements, claim, check(spec), decision(code), ["validation:runtime"]);
	const rule = (value: JsonObject) => ({ r: role([value]) });
	const where = (value: Value) => rule({ ...ALLOW_READ, where: value });
	const policies: readonly [string, readonly string[], string, CheckSpec][] = [
		[
			"pc-missing-roles",
			["C1"],
			"A policy needs roles.",
			{ policy: { version: "1.0", resources: RESOURCES } },
		],
		[
			"pc-version-empty",
			["C1"],
			"An empty version is invalid.",
			{ policy: { ...policy(rule(ALLOW_READ)), version: "" } },
		],
		[
			"pc-version-number",
			["C1"],
			"A numeric version is invalid.",
			{ policy: { ...policy(rule(ALLOW_READ)), version: 2 } },
		],
		[
			"pc-resources-empty",
			["C2"],
			"A policy needs at least one resource type.",
			{ policy: policy({}, {}) },
		],
		[
			"pc-actions-empty",
			["C2"],
			"A resource needs actions.",
			{ policy: policy(rule(ALLOW_READ), { ...RESOURCES, page: { actions: [] } }) },
		],
		[
			"pc-actions-duplicate",
			["C2"],
			"Actions must be distinct.",
			{ policy: policy(rule(ALLOW_READ), { ...RESOURCES, page: { actions: ["read", "read"] } }) },
		],
		[
			"pc-parent-unknown",
			["C2"],
			"A parent must be declared.",
			{
				policy: policy(rule(ALLOW_READ), {
					...RESOURCES,
					page: { parent: "book", actions: ["read"] },
				}),
			},
		],
		[
			"pc-parent-cycle",
			["C2"],
			"Parent chains may not loop.",
			{
				policy: policy(rule(ALLOW_READ), {
					...RESOURCES,
					a: { parent: "b", actions: ["read"] },
					b: { parent: "a", actions: ["read"] },
				}),
			},
		],
		["pc-roles-empty", ["C3"], "A policy needs at least one role.", { roles: {} }],
		[
			"pc-role-scope-unknown",
			["C3"],
			"A role scope must be declared.",
			{ roles: { r: { scope: "page", rules: [] } } },
		],
		[
			"pc-inherits-unknown",
			["C3"],
			"Inherited roles must exist.",
			{ roles: { r: role([ALLOW_READ], { inherits: ["ghost"] }) } },
		],
		[
			"pc-inherits-scope",
			["C3", "C18"],
			"Inherited roles share the scope.",
			{
				roles: { base: { scope: "ws", rules: [] }, r: role([ALLOW_READ], { inherits: ["base"] }) },
			},
		],
		[
			"pc-inherits-cycle",
			["C3", "C18"],
			"Inheritance may not loop.",
			{ roles: { a: role([], { inherits: ["r"] }), r: role([ALLOW_READ], { inherits: ["a"] }) } },
		],
		[
			"pc-rule-undeclared",
			["C4"],
			"A rule permission must be declared.",
			{ roles: rule({ effect: "allow", permission: "doc:share" }) },
		],
		[
			"pc-rule-outside-scope",
			["C4"],
			"Rules may not target an ancestor of the role scope.",
			{ roles: rule({ effect: "allow", permission: "ws:read" }) },
		],
		[
			"pc-rule-effect",
			["C4"],
			"effect must be allow or deny.",
			{ roles: rule({ effect: "grant", permission: "doc:read" }) },
		],
		[
			"pc-rule-extra-member",
			["C4", "C36"],
			"Rules are closed objects.",
			{ roles: rule({ ...ALLOW_READ, priority: 1 }) },
		],
		[
			"pc-rule-fields-empty",
			["C4"],
			"fields must be non-empty.",
			{ roles: rule({ ...ALLOW_READ, fields: [] }) },
		],
		[
			"pc-rule-fields-null",
			["C4", "C32"],
			"fields null is not omitted.",
			{ roles: rule({ ...ALLOW_READ, fields: null }) },
		],
		["pc-condition-null", ["C5", "C32"], "where null is not omitted.", { roles: where(null) }],
		[
			"pc-condition-all-empty",
			["C5", "C23"],
			"all needs at least one child.",
			{ roles: where({ all: [] }) },
		],
		[
			"pc-condition-any-empty",
			["C5", "C23"],
			"any needs at least one child.",
			{ roles: where({ any: [] }) },
		],
		[
			"pc-condition-not-array",
			["C5", "C23"],
			"not takes a condition, not an array.",
			{ roles: where({ not: [T] }) },
		],
		[
			"pc-condition-two-forms",
			["C5"],
			"A node has exactly one logical form.",
			{ roles: where({ all: [T], any: [T] }) },
		],
		[
			"pc-fact-root",
			["C5", "C22"],
			"Fact roots are subject, resource and context.",
			{ roles: where(leaf("user.id", "equals", "a")) },
		],
		[
			"pc-fact-unsafe-segment",
			["C5", "C37"],
			"Fact segments use the safe-name grammar.",
			{ roles: where(leaf("resource.__proto__", "exists")) },
		],
		[
			"pc-fact-root-only",
			["C5"],
			"A fact needs a segment below its root.",
			{ roles: where(leaf("context", "exists")) },
		],
		[
			"pc-operator-unknown",
			["C5"],
			"Unknown operators are rejected.",
			{ roles: where(leaf("resource.v", "matches", "a")) },
		],
		[
			"pc-exists-non-boolean",
			["C5", "C31"],
			"exists takes a boolean value.",
			{ roles: where(leaf("resource.v", "exists", "yes")) },
		],
		[
			"pc-literal-fact-key",
			["C6"],
			"A literal containing a fact key is rejected.",
			{ roles: where(leaf("resource.v", "equals", { a: { fact: "subject.id" } })) },
		],
		[
			"pc-fact-reference-extra",
			["C6"],
			"A fact reference has exactly one member.",
			{ roles: where(leaf("resource.v", "equals", { fact: "subject.id", x: 1 })) },
		],
		[
			"pc-fact-reference-bad-path",
			["C6"],
			"A mistyped fact root inside an operand is rejected.",
			{ roles: where(leaf("resource.v", "equals", { fact: "subjct.id" })) },
		],
	];
	for (const [id, statements, claim, spec] of policies)
		book.add(id, statements, claim, check(spec), REJECTED, ["validation:policy"]);
	const literals: readonly [string, string, string, string, Value][] = [
		["oneOf", "C25", "empty-array", "oneOf needs a non-empty literal array.", []],
		["oneOf", "C25", "string", "oneOf needs an array literal.", "a"],
		["noneOf", "C25", "empty-array", "noneOf needs a non-empty literal array.", []],
		["containsAll", "C27", "empty-array", "containsAll needs a non-empty literal array.", []],
		["containsAll", "C27", "string", "containsAll needs an array literal.", "a"],
		["sizeEquals", "C28", "negative", "sizeEquals needs a non-negative integer.", -1],
		["sizeEquals", "C28", "fraction", "sizeEquals needs an integer.", 1.5],
		["sizeEquals", "C28", "string", "sizeEquals needs a number.", "2"],
		["startsWith", "C29", "empty", "startsWith needs a non-empty string.", ""],
		["endsWith", "C29", "number", "endsWith needs a string.", 1],
		["lessThan", "C30", "boolean", "Ordering needs a number or string literal.", true],
		["greaterThan", "C30", "null", "Ordering needs a number or string literal.", null],
		["lessThanOrEqual", "C30", "array", "Ordering needs a number or string literal.", [1]],
		["greaterThanOrEqual", "C30", "object", "Ordering needs a number or string literal.", { a: 1 }],
	];
	for (const [operator, statement, kind, claim, value] of literals) {
		const name = operator.toLowerCase();
		const input = check({ roles: where(leaf("resource.v", operator, value)) });
		const tags = ["validation:literal-operand", `rejects:${name}`];
		book.add(`pc-literal-${name}-${kind}`, ["C6", statement], claim, input, REJECTED, tags);
	}
}

function precedenceVectors(book: VectorBook): void {
	const badSubject = { type: "user", id: "" };
	const badAssignment = { ...assignment("r"), extra: 1 };
	const cases: readonly [string, readonly string[], string, CheckSpec, Expectation][] = [
		[
			"p-binding-key-over-subject",
			["C10"],
			"An unknown binding key is found before a bad subject.",
			{ binding: { subject: badSubject, assignments: [], extra: 1 } },
			decision("INVALID_REQUEST"),
		],
		[
			"p-subject-over-assignments",
			["C10"],
			"The subject is validated before assignments.",
			{ binding: { subject: badSubject, assignments: [badAssignment] } },
			decision("INVALID_SUBJECT"),
		],
		[
			"p-assignments-over-principals",
			["C10"],
			"Assignments are validated before principals.",
			{ binding: { subject: ALICE, assignments: [badAssignment], principals: [ALICE] } },
			decision("INVALID_ASSIGNMENT"),
		],
		[
			"p-principals-over-context",
			["C10"],
			"Principals are validated before context.",
			{ binding: { subject: ALICE, assignments: [], principals: [ALICE], context: [] } },
			decision("INVALID_SUBJECT"),
		],
		[
			"p-binding-over-request",
			["C10", "C15"],
			"The binding is validated before the request.",
			{ binding: { subject: badSubject, assignments: [] }, permission: "doc:*" },
			decision("INVALID_SUBJECT"),
		],
		[
			"p-assignment-shape-over-request",
			["C13", "C15"],
			"Assignment shape is a binding failure and precedes the request.",
			{ assignments: [badAssignment], permission: "doc:*" },
			decision("INVALID_ASSIGNMENT"),
		],
		[
			"p-request-over-scope-mismatch",
			["C15"],
			"A role/scope mismatch is settled after the request.",
			{ assignments: [assignment("r", WS)], permission: "doc:*" },
			decision("INVALID_REQUEST"),
		],
		[
			"p-request-over-resource",
			["C15"],
			"The request is validated before the resource.",
			{ permission: "doc:*", resource: { ref: DOC } },
			decision("INVALID_REQUEST"),
		],
		[
			"p-undeclared-over-resource",
			["C15"],
			"An undeclared permission precedes the resource.",
			{ permission: "doc:share", resource: { ref: DOC } },
			decision("INVALID_REQUEST"),
		],
		[
			"p-resource-over-unknown-role",
			["C15", "C16"],
			"The resource precedes assignment roles.",
			{ assignments: [assignment("nobody")], resource: { ref: DOC } },
			decision("RESOURCE_MISMATCH"),
		],
		[
			"p-unknown-role-over-scope",
			["C15"],
			"Unknown roles are found across all assignments before scope mismatches.",
			{ assignments: [assignment("r", WS), assignment("nobody")] },
			decision("UNKNOWN_ROLE"),
		],
		[
			"p-assignment-over-rules",
			["C15", "C19"],
			"Assignment errors precede rule evaluation.",
			{ assignments: [assignment("r"), assignment("nobody")] },
			decision("UNKNOWN_ROLE"),
		],
		[
			"p-policy-over-binding",
			["W15", "C10"],
			"A policy rejection precedes every binding check.",
			{ roles: {}, binding: { subject: badSubject } },
			REJECTED,
		],
		[
			"p-member-order",
			["C10"],
			"Core's stage order, not member order, decides: context before subject in the document.",
			{ binding: { context: [], assignments: [], subject: badSubject } },
			decision("INVALID_SUBJECT"),
		],
	];
	for (const [id, statements, claim, spec, expect] of cases)
		book.add(id, statements, claim, check(spec), expect, ["precedence:core"]);
}

function procedureVectors(book: VectorBook): void {
	const team = { type: "team", id: "t1" };
	const team2 = { type: "team", id: "t2" };
	const blocker = role([DENY_READ]);
	const editor = role([ALLOW_READ]);
	const cases: readonly [string, readonly string[], string, CheckSpec, Expectation][] = [
		[
			"dp-allow",
			["C19", "W17", "C34"],
			"A matching allow is ALLOWED and attributed.",
			{},
			decision("ALLOWED", allowMatch("r")),
		],
		[
			"dp-not-granted",
			["C19", "W17", "C34"],
			"No applicable rule is NOT_GRANTED with no match.",
			{ assignments: [] },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-deny-wins",
			["C19", "W17", "C34"],
			"A matching deny wins over an allow.",
			{ roles: { editor, blocker }, assignments: [assignment("editor"), assignment("blocker")] },
			decision("EXPLICIT_DENY", denyMatch("blocker")),
		],
		[
			"dp-deny-wins-reversed",
			["C19"],
			"Deny precedence does not depend on assignment order.",
			{ roles: { editor, blocker }, assignments: [assignment("blocker"), assignment("editor")] },
			decision("EXPLICIT_DENY", denyMatch("blocker")),
		],
		[
			"dp-deny-same-role",
			["C19"],
			"A deny wins inside one role whatever the rule order.",
			{ roles: { r: role([ALLOW_READ, DENY_READ]) } },
			decision("EXPLICIT_DENY", denyMatch("r")),
		],
		[
			"dp-wildcard",
			["C20", "W17"],
			"A wildcard rule matches a concrete action and is reported as written.",
			{ roles: { r: role([{ effect: "allow", permission: "doc:*" }]) }, permission: "doc:delete" },
			decision("ALLOWED", allowMatch("r", "doc:*")),
		],
		[
			"dp-other-action",
			["C20"],
			"A rule for another action does not match.",
			{ roles: { r: role([{ effect: "allow", permission: "doc:update" }]) } },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-ancestor-scope",
			["C17"],
			"A descendants assignment on an ancestor applies.",
			{
				roles: { r: { scope: "ws", rules: [ALLOW_READ] } },
				assignments: [assignment("r", WS, "descendants")],
			},
			decision("ALLOWED", allowMatch("r")),
		],
		[
			"dp-ancestor-self",
			["C17"],
			"A self assignment on an ancestor does not apply.",
			{
				roles: { r: { scope: "ws", rules: [ALLOW_READ] } },
				assignments: [assignment("r", WS, "self")],
			},
			decision("NOT_GRANTED", null),
		],
		[
			"dp-descendants-includes-self",
			["C17"],
			"descendants covers the scope resource itself.",
			{ assignments: [assignment("r", DOC, "descendants")] },
			decision("ALLOWED", allowMatch("r")),
		],
		[
			"dp-other-resource",
			["C17"],
			"An assignment on another resource does not apply.",
			{ assignments: [assignment("r", { type: "doc", id: "d2" })] },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-other-subject",
			["C17"],
			"Another subject's assignment does not apply.",
			{ assignments: [assignment("r", DOC, "self", { type: "user", id: "bob" })] },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-subject-type-distinct",
			["C17"],
			"Subject type is part of identity.",
			{ assignments: [assignment("r", DOC, "self", { type: "service", id: "alice" })] },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-inherit",
			["C18", "W17"],
			"An inherited allow is attributed to the defining role.",
			{
				roles: { base: editor, child: role([], { inherits: ["base"] }) },
				assignments: [assignment("child")],
			},
			decision("ALLOWED", allowMatch("base")),
		],
		[
			"dp-inherit-deny",
			["C18", "C19"],
			"Inherited denies keep their effect.",
			{
				roles: { blocker, child: role([ALLOW_READ], { inherits: ["blocker"] }) },
				assignments: [assignment("child")],
			},
			decision("EXPLICIT_DENY", denyMatch("blocker")),
		],
		[
			"dp-inherit-order",
			["C18", "C21"],
			"Inherited rules come first, in inherits order.",
			{
				roles: { a: editor, b: editor, child: role([ALLOW_READ], { inherits: ["a", "b"] }) },
				assignments: [assignment("child")],
			},
			decision("ALLOWED", allowMatch("a")),
		],
		[
			"dp-inherit-order-reversed",
			["C18", "C21"],
			"Reordering inherits changes attribution only.",
			{
				roles: { a: editor, b: editor, child: role([ALLOW_READ], { inherits: ["b", "a"] }) },
				assignments: [assignment("child")],
			},
			decision("ALLOWED", allowMatch("b")),
		],
		[
			"dp-assignment-order",
			["C21", "W17"],
			"The first applicable assignment's rule is reported.",
			{ roles: { a: editor, b: editor }, assignments: [assignment("a"), assignment("b")] },
			decision("ALLOWED", allowMatch("a")),
		],
		[
			"dp-assignment-order-reversed",
			["C21"],
			"Reversing assignments changes attribution only.",
			{ roles: { a: editor, b: editor }, assignments: [assignment("b"), assignment("a")] },
			decision("ALLOWED", allowMatch("b")),
		],
		[
			"dp-rule-order",
			["C21", "C20"],
			"The first matching rule in a role is reported.",
			{
				roles: {
					r: role([
						{ effect: "allow", permission: "doc:*", fields: ["title"] },
						ALLOW_READ,
						{ effect: "allow", permission: "doc:*" },
					]),
				},
			},
			decision("ALLOWED", allowMatch("r", "doc:read")),
		],
		[
			"dp-principal",
			["C12", "C17", "W17"],
			"A group principal's assignment applies and is named in via.",
			{ bindingExtra: { principals: [team] }, assignments: [assignment("r", DOC, "self", team)] },
			decision("ALLOWED", allowMatch("r", "doc:read", team)),
		],
		[
			"dp-principal-subject-preferred",
			["C21"],
			"A rule the subject holds directly has no via.",
			{
				bindingExtra: { principals: [team] },
				assignments: [assignment("r", DOC, "self", team), assignment("r")],
			},
			decision("ALLOWED", allowMatch("r")),
		],
		[
			"dp-principal-deny",
			["C19", "C21"],
			"A group's deny wins over the subject's allow.",
			{
				roles: { editor, blocker },
				bindingExtra: { principals: [team] },
				assignments: [assignment("editor"), assignment("blocker", DOC, "self", team)],
			},
			decision("EXPLICIT_DENY", denyMatch("blocker", "doc:read", team)),
		],
		[
			"dp-principal-order",
			["C21"],
			"Principal assignments are taken in assignment order.",
			{
				roles: { a: editor, b: editor },
				bindingExtra: { principals: [team, team2] },
				assignments: [assignment("b", DOC, "self", team2), assignment("a", DOC, "self", team)],
			},
			decision("ALLOWED", allowMatch("b", "doc:read", team2)),
		],
		[
			"dp-principal-not-member",
			["C12", "C17"],
			"An assignment to a group the binding does not carry does not apply.",
			{ bindingExtra: { principals: [team] }, assignments: [assignment("r", DOC, "self", team2)] },
			decision("NOT_GRANTED", null),
		],
		[
			"dp-principals-empty",
			["C12"],
			"An empty principals array is valid.",
			{ bindingExtra: { principals: [] } },
			decision("ALLOWED", allowMatch("r")),
		],
	];
	for (const [id, statements, claim, spec, expect] of cases)
		book.add(id, statements, claim, check(spec), expect, ["procedure:decision"]);
	const fieldRole = (fields: readonly string[], effect = "allow") => ({
		effect,
		permission: "doc:read",
		fields,
	});
	const fieldCases: readonly [
		string,
		string,
		readonly Value[],
		string | undefined,
		DecisionCode,
	][] = [
		[
			"f-allow-exact",
			"A field-restricted allow grants its exact field.",
			[fieldRole(["title"])],
			"title",
			"ALLOWED",
		],
		[
			"f-allow-star",
			"* matches exactly one segment.",
			[fieldRole(["metadata.*"])],
			"metadata.visibility",
			"ALLOWED",
		],
		[
			"f-allow-star-deeper",
			"* does not match two segments.",
			[fieldRole(["metadata.*"])],
			"metadata.visibility.level",
			"NOT_GRANTED",
		],
		[
			"f-allow-star-parent",
			"metadata.* does not grant metadata.",
			[fieldRole(["metadata.*"])],
			"metadata",
			"NOT_GRANTED",
		],
		[
			"f-allow-globstar-zero",
			"** matches zero segments.",
			[fieldRole(["metadata.**"])],
			"metadata",
			"ALLOWED",
		],
		[
			"f-allow-globstar-many",
			"** matches several segments.",
			[fieldRole(["metadata.**"])],
			"metadata.a.b",
			"ALLOWED",
		],
		[
			"f-allow-resource-wide",
			"A field-restricted allow never grants a resource-wide request.",
			[fieldRole(["title"])],
			undefined,
			"NOT_GRANTED",
		],
		[
			"f-allow-unrestricted-field",
			"An unrestricted allow grants any field.",
			[ALLOW_READ],
			"anything",
			"ALLOWED",
		],
		[
			"f-deny-resource-wide",
			"A field-restricted deny matches a resource-wide request.",
			[ALLOW_READ, fieldRole(["secret"], "deny")],
			undefined,
			"EXPLICIT_DENY",
		],
		[
			"f-deny-ancestor",
			"A deny on metadata.secret matches metadata.",
			[ALLOW_READ, fieldRole(["metadata.secret"], "deny")],
			"metadata",
			"EXPLICIT_DENY",
		],
		[
			"f-deny-descendant",
			"A deny on metadata.secret matches metadata.secret.value.",
			[ALLOW_READ, fieldRole(["metadata.secret"], "deny")],
			"metadata.secret.value",
			"EXPLICIT_DENY",
		],
		[
			"f-deny-sibling",
			"A deny on metadata.secret does not match metadata.public.",
			[ALLOW_READ, fieldRole(["metadata.secret"], "deny")],
			"metadata.public",
			"ALLOWED",
		],
		[
			"f-deny-star-single",
			"A deny on *.secret matches any single-segment field.",
			[ALLOW_READ, fieldRole(["*.secret"], "deny")],
			"title",
			"EXPLICIT_DENY",
		],
		[
			"f-deny-globstar",
			"A deny pattern starting with ** matches every field.",
			[ALLOW_READ, fieldRole(["**"], "deny")],
			"a.b",
			"EXPLICIT_DENY",
		],
		[
			"f-deny-unrelated",
			"A deny on title does not match body.",
			[ALLOW_READ, fieldRole(["title"], "deny")],
			"body",
			"ALLOWED",
		],
	];
	for (const [id, claim, rules, field, code] of fieldCases) {
		const request =
			field === undefined ? { permission: "doc:read" } : { permission: "doc:read", field };
		// Every rule here is in role r with permission doc:read, so attribution follows the code.
		const matched =
			code === "ALLOWED" ? allowMatch("r") : code === "EXPLICIT_DENY" ? denyMatch("r") : null;
		book.add(
			id,
			["C20", "C14", "W17"],
			claim,
			check({ roles: { r: role(rules) }, request }),
			decision(code, matched),
			["procedure:fields"],
		);
	}
}

function probeVectors(book: VectorBook): void {
	const res = (attributes: JsonObject): Facts => ({ resource: attributes });
	const ctx = (context: JsonObject): Facts => ({ context });
	const eq = (value: Value) => leaf("resource.v", "equals", value);
	const op = (operator: string, value: Value) => leaf("resource.v", operator, value);
	const dyn = (operator: string, fact = "context.o") => leaf("resource.v", operator, { fact });
	type Row = readonly [
		string,
		readonly string[],
		string,
		Value,
		Facts,
		ProbeTruth,
		(readonly string[])?,
	];
	const rows: readonly Row[] = [
		[
			"op-eq-string-true",
			["C24"],
			"equals on equal strings is true",
			eq("a"),
			res({ v: "a" }),
			"true",
		],
		[
			"op-eq-string-false",
			["C24"],
			"equals on different strings is false",
			eq("b"),
			res({ v: "a" }),
			"false",
		],
		["op-eq-number-spelling", ["C24", "H1"], "1 equals 1.0", eq(raw("1.0")), res({ v: 1 }), "true"],
		[
			"op-eq-number-exponent",
			["C24", "H1"],
			"1e2 equals 100",
			eq(100),
			res({ v: raw("1e2") }),
			"true",
		],
		[
			"op-eq-negative-zero-fact",
			["C24", "H4", "H10", "C8"],
			"-0 in a fact equals 0",
			leaf("context.n", "equals", 0),
			ctx({ n: raw("-0") }),
			"true",
			["settling:negative-zero"],
		],
		[
			"op-eq-negative-zero-literal",
			["C24", "H4", "C8"],
			"0 equals a -0 literal",
			eq(raw("-0")),
			res({ v: 0 }),
			"true",
			["settling:negative-zero"],
		],
		[
			"op-eq-bool-false",
			["C24"],
			"true equals false is false",
			eq(false),
			res({ v: true }),
			"false",
		],
		[
			"op-eq-null-present",
			["C24", "C32"],
			"a present null equals null",
			eq(null),
			res({ v: null }),
			"true",
		],
		[
			"op-eq-null-missing",
			["C24", "C32", "C22"],
			"a missing fact is unknown, not null",
			eq(null),
			res({}),
			"unknown",
		],
		["op-eq-type-mismatch", ["C24"], '"1" equals 1 is false', eq(1), res({ v: "1" }), "false"],
		[
			"op-eq-array-equal",
			["C24"],
			"arrays with equal elements in order are equal",
			eq([1, "a"]),
			res({ v: [1, "a"] }),
			"true",
		],
		["op-eq-array-order", ["C24"], "array order matters", eq([2, 1]), res({ v: [1, 2] }), "false"],
		["op-eq-array-length", ["C24"], "a prefix is not equal", eq([1, 2]), res({ v: [1] }), "false"],
		[
			"op-eq-object-key-order",
			["C24", "H7"],
			"object member order does not matter",
			eq({ b: 2, a: 1 }),
			res({ v: { a: 1, b: 2 } }),
			"true",
		],
		[
			"op-eq-object-subset",
			["C24"],
			"a subset object is not equal",
			eq({ a: 1, b: 2 }),
			res({ v: { a: 1 } }),
			"false",
		],
		[
			"op-eq-object-key-order-dynamic",
			["C24", "H7", "C6"],
			"two runtime objects with members in different orders are equal",
			dyn("equals"),
			{ resource: { v: { b: 2, a: 1 } }, context: { o: { a: 1, b: 2 } } },
			"true",
		],
		["op-eq-object-vs-array", ["C24"], "{} does not equal []", eq([]), res({ v: {} }), "false"],
		[
			"op-eq-nested",
			["C24"],
			"nested structures compare deeply",
			eq({ a: [{ b: null }] }),
			res({ v: { a: [{ b: null }] } }),
			"true",
		],
		[
			"op-eq-no-normalization",
			["C24", "H5"],
			"NFC and NFD spellings differ",
			eq(E_COMBINING_ACUTE),
			res({ v: E_ACUTE }),
			"false",
		],
		[
			"op-eq-fact-operand",
			["C24", "C22"],
			"a fact operand resolves to the subject id",
			dyn("equals", "subject.id"),
			res({ v: "alice" }),
			"true",
		],
		[
			"op-eq-fact-operand-missing",
			["C24", "C22"],
			"a missing operand fact is unknown",
			dyn("equals"),
			res({ v: 1 }),
			"unknown",
		],
		[
			"op-eq-unsafe-integer-fact",
			["C24", "H1"],
			"9007199254740993 decodes to 9007199254740992",
			leaf("context.n", "equals", 9007199254740992),
			ctx({ n: raw("9007199254740993") }),
			"true",
			["settling:unsafe-integer"],
		],
		[
			"op-eq-unsafe-integer-literal",
			["C24", "H1"],
			"a 9007199254740993 literal equals 9007199254740992",
			leaf("context.n", "equals", raw("9007199254740993")),
			ctx({ n: 9007199254740992 }),
			"true",
			["settling:unsafe-integer"],
		],
		[
			"op-eq-lone-surrogate",
			["C24", "H5"],
			"an unpaired surrogate equals itself",
			leaf("context.s", "equals", raw('"\\ud800"')),
			ctx({ s: raw('"\\ud800"') }),
			"true",
			["settling:lone-surrogate"],
		],
		[
			"op-eq-lone-surrogate-vs-pair",
			["C24", "H5"],
			"a lone high surrogate is not the pair",
			leaf("context.s", "equals", raw('"\\ud83d"')),
			ctx({ s: EMOJI }),
			"false",
			["settling:lone-surrogate"],
		],
		[
			"op-eq-underflow",
			["C24", "H3"],
			"1e-999 decodes to 0",
			leaf("context.n", "equals", 0),
			ctx({ n: raw("1e-999") }),
			"true",
			["settling:underflow"],
		],
		[
			"op-eq-negative-underflow",
			["C24", "H3", "H4"],
			"-1e-999 decodes to -0, which equals 0",
			leaf("context.n", "equals", 0),
			ctx({ n: raw("-1e-999") }),
			"true",
			["settling:underflow"],
		],
		[
			"op-eq-subnormal",
			["C24", "H3"],
			"5e-324 is a subnormal, equal to its other spelling",
			leaf("context.n", "equals", raw("4.9406564584124654e-324")),
			ctx({ n: raw("5e-324") }),
			"true",
			["settling:underflow"],
		],
		[
			"op-eq-reserved-id",
			["C22"],
			"subject.id ignores an attribute named id",
			leaf("subject.id", "equals", "alice"),
			{ subject: { id: "mallory" } },
			"true",
		],
		[
			"op-eq-reserved-resource-type",
			["C22"],
			"resource.type ignores an attribute named type",
			leaf("resource.type", "equals", "doc"),
			res({ type: "spoof" }),
			"true",
		],
		[
			"op-eq-array-no-index",
			["C22"],
			"facts do not traverse arrays",
			leaf("resource.v.length", "equals", 1),
			res({ v: ["a"] }),
			"unknown",
		],
		[
			"op-eq-through-scalar",
			["C22"],
			"facts do not traverse scalars",
			leaf("resource.v.a", "equals", 1),
			res({ v: "a" }),
			"unknown",
		],
		[
			"op-neq-true",
			["C24"],
			"notEquals on different values is true",
			op("notEquals", "b"),
			res({ v: "a" }),
			"true",
		],
		[
			"op-neq-false",
			["C24"],
			"notEquals on equal values is false",
			op("notEquals", "a"),
			res({ v: "a" }),
			"false",
		],
		[
			"op-neq-missing",
			["C24", "C22"],
			"notEquals on a missing fact is unknown",
			op("notEquals", "a"),
			res({}),
			"unknown",
		],
		[
			"op-oneof-true",
			["C25"],
			"oneOf finds a member",
			op("oneOf", ["a", "b"]),
			res({ v: "b" }),
			"true",
		],
		[
			"op-oneof-false",
			["C25"],
			"oneOf without a member is false",
			op("oneOf", ["a", "b"]),
			res({ v: "c" }),
			"false",
		],
		[
			"op-oneof-structural",
			["C25"],
			"oneOf compares structurally",
			op("oneOf", [{ a: 1 }]),
			res({ v: { a: 1 } }),
			"true",
		],
		[
			"op-oneof-dynamic-empty",
			["C25", "C6"],
			"a dynamic empty operand is unknown",
			dyn("oneOf"),
			{ resource: { v: "a" }, context: { o: [] } },
			"unknown",
		],
		[
			"op-oneof-dynamic-string",
			["C25"],
			"a dynamic non-array operand is unknown",
			dyn("oneOf"),
			{ resource: { v: "a" }, context: { o: "a" } },
			"unknown",
		],
		[
			"op-oneof-missing",
			["C25", "C22"],
			"oneOf on a missing fact is unknown",
			op("oneOf", ["a"]),
			res({}),
			"unknown",
		],
		[
			"op-noneof-true",
			["C25"],
			"noneOf without a member is true",
			op("noneOf", ["a", "b"]),
			res({ v: "c" }),
			"true",
		],
		[
			"op-noneof-false",
			["C25"],
			"noneOf with a member is false",
			op("noneOf", ["a", "b"]),
			res({ v: "a" }),
			"false",
		],
		[
			"op-noneof-dynamic-empty",
			["C25"],
			"a dynamic empty noneOf operand is unknown",
			dyn("noneOf"),
			{ resource: { v: "a" }, context: { o: [] } },
			"unknown",
		],
		[
			"op-contains-array-true",
			["C26"],
			"array contains an element",
			op("contains", "b"),
			res({ v: ["a", "b"] }),
			"true",
		],
		[
			"op-contains-array-false",
			["C26"],
			"array without the element is false",
			op("contains", "c"),
			res({ v: ["a", "b"] }),
			"false",
		],
		[
			"op-contains-array-empty-string",
			["C26"],
			"array contains can find an empty-string element",
			op("contains", ""),
			res({ v: ["", "x"] }),
			"true",
		],
		[
			"op-contains-array-structural",
			["C26"],
			"array contains compares structurally",
			op("contains", { a: 1 }),
			res({ v: [{ a: 1 }] }),
			"true",
		],
		[
			"op-contains-string-true",
			["C26"],
			"string contains a substring",
			op("contains", "ell"),
			res({ v: "hello" }),
			"true",
		],
		[
			"op-contains-string-false",
			["C26"],
			"string without the substring is false",
			op("contains", "xyz"),
			res({ v: "hello" }),
			"false",
		],
		[
			"op-contains-string-empty-needle",
			["C26"],
			"an empty string needle is unknown",
			op("contains", ""),
			res({ v: "abc" }),
			"unknown",
		],
		[
			"op-contains-number",
			["C26"],
			"contains on a number is unknown",
			op("contains", 5),
			res({ v: 5 }),
			"unknown",
		],
		[
			"op-contains-string-number-needle",
			["C26"],
			"a number needle in a string is unknown",
			op("contains", 1),
			res({ v: "a1" }),
			"unknown",
		],
		[
			"op-contains-code-unit",
			["C26", "H9"],
			"string contains matches code units",
			leaf("context.s", "contains", raw('"\\ude00"')),
			ctx({ s: EMOJI }),
			"true",
			["settling:lone-surrogate"],
		],
		[
			"op-containsall-true",
			["C27"],
			"a superset contains all",
			op("containsAll", ["c", "a"]),
			res({ v: ["a", "b", "c"] }),
			"true",
		],
		[
			"op-containsall-false",
			["C27"],
			"a missing element is false",
			op("containsAll", ["a", "b"]),
			res({ v: ["a"] }),
			"false",
		],
		[
			"op-containsall-structural",
			["C27"],
			"containsAll compares structurally",
			op("containsAll", [[2]]),
			res({ v: [{ a: 1 }, [2]] }),
			"true",
		],
		[
			"op-containsall-repeated",
			["C27"],
			"repeated expected elements need one actual",
			op("containsAll", ["a", "a"]),
			res({ v: ["a"] }),
			"true",
		],
		[
			"op-containsall-dynamic-empty",
			["C27"],
			"a dynamic empty operand is unknown",
			dyn("containsAll"),
			{ resource: { v: ["a"] }, context: { o: [] } },
			"unknown",
		],
		[
			"op-containsall-object-key-order",
			["C27", "H7", "C6"],
			"containsAll ignores object member order in runtime elements",
			dyn("containsAll"),
			{ resource: { v: [{ b: 2, a: 1 }] }, context: { o: [{ a: 1, b: 2 }] } },
			"true",
		],
		[
			"op-containsall-array-order",
			["C27", "C6"],
			"containsAll keeps array order in runtime elements",
			dyn("containsAll"),
			{ resource: { v: [[1, 2]] }, context: { o: [[2, 1]] } },
			"false",
		],
		[
			"op-containsall-string",
			["C27"],
			"containsAll on a string is unknown",
			op("containsAll", ["a"]),
			res({ v: "abc" }),
			"unknown",
		],
		[
			"op-size-array-true",
			["C28"],
			"array length matches",
			op("sizeEquals", 3),
			res({ v: [1, 2, 3] }),
			"true",
		],
		[
			"op-size-array-false",
			["C28"],
			"array length differs",
			op("sizeEquals", 2),
			res({ v: [1, 2, 3] }),
			"false",
		],
		[
			"op-size-code-units",
			["C28", "H9"],
			"a non-BMP character has length 2",
			op("sizeEquals", 2),
			res({ v: EMOJI }),
			"true",
		],
		[
			"op-size-not-code-points",
			["C28", "H9"],
			"length is not the code-point count",
			op("sizeEquals", 1),
			res({ v: EMOJI }),
			"false",
		],
		[
			"op-size-lone-surrogate",
			["C28", "H5"],
			"an unpaired surrogate has length 1",
			leaf("context.s", "sizeEquals", 1),
			ctx({ s: raw('"\\ud800"') }),
			"true",
			["settling:lone-surrogate"],
		],
		[
			"op-size-empty-negative-zero",
			["C28", "H4"],
			"a -0 literal is the integer 0",
			op("sizeEquals", raw("-0")),
			res({ v: "" }),
			"true",
			["settling:negative-zero"],
		],
		[
			"op-size-512-units",
			["C28", "C8"],
			"a 512-unit string (256 non-BMP characters) is admitted with length 512",
			leaf("context.s", "sizeEquals", 512),
			ctx({ s: EMOJI.repeat(256) }),
			"true",
			["limit:string", "boundary:exact"],
		],
		[
			"op-size-512-not-256",
			["C28", "C8"],
			"the 512-unit string does not have length 256",
			leaf("context.s", "sizeEquals", 256),
			ctx({ s: EMOJI.repeat(256) }),
			"false",
			["limit:string"],
		],
		[
			"op-size-number",
			["C28"],
			"sizeEquals on a number is unknown",
			op("sizeEquals", 1),
			res({ v: 5 }),
			"unknown",
		],
		[
			"op-size-dynamic-negative",
			["C28", "C6"],
			"a dynamic negative size is unknown",
			dyn("sizeEquals"),
			{ resource: { v: "" }, context: { o: -1 } },
			"unknown",
		],
		[
			"op-size-dynamic-fraction",
			["C28"],
			"a dynamic fractional size is unknown",
			dyn("sizeEquals"),
			{ resource: { v: "a" }, context: { o: 1.5 } },
			"unknown",
		],
		[
			"op-size-dynamic-string",
			["C28"],
			"a dynamic string size is unknown",
			dyn("sizeEquals"),
			{ resource: { v: "ab" }, context: { o: "2" } },
			"unknown",
		],
		[
			"op-starts-true",
			["C29"],
			"startsWith on a prefix is true",
			op("startsWith", "he"),
			res({ v: "hello" }),
			"true",
		],
		[
			"op-starts-false",
			["C29"],
			"startsWith on a non-prefix is false",
			op("startsWith", "lo"),
			res({ v: "hello" }),
			"false",
		],
		[
			"op-starts-dynamic-empty",
			["C29", "C6"],
			"a dynamic empty prefix is unknown",
			dyn("startsWith"),
			{ resource: { v: "a" }, context: { o: "" } },
			"unknown",
		],
		[
			"op-starts-number",
			["C29"],
			"startsWith on a number is unknown",
			op("startsWith", "1"),
			res({ v: 12 }),
			"unknown",
		],
		[
			"op-starts-surrogate-half",
			["C29", "H9"],
			"startsWith matches a leading high surrogate",
			leaf("context.s", "startsWith", raw('"\\ud83d"')),
			ctx({ s: EMOJI }),
			"true",
			["settling:lone-surrogate"],
		],
		[
			"op-ends-true",
			["C29"],
			"endsWith on a suffix is true",
			op("endsWith", "lo"),
			res({ v: "hello" }),
			"true",
		],
		[
			"op-ends-false",
			["C29"],
			"endsWith on a non-suffix is false",
			op("endsWith", "he"),
			res({ v: "hello" }),
			"false",
		],
		[
			"op-ends-dynamic-empty",
			["C29"],
			"a dynamic empty suffix is unknown",
			dyn("endsWith"),
			{ resource: { v: "a" }, context: { o: "" } },
			"unknown",
		],
		["op-lt-number-true", ["C30"], "1 < 2", op("lessThan", 2), res({ v: 1 }), "true"],
		["op-lt-number-false", ["C30"], "2 < 1 is false", op("lessThan", 1), res({ v: 2 }), "false"],
		["op-lt-equal", ["C30"], "2 < 2 is false", op("lessThan", 2), res({ v: 2 }), "false"],
		["op-lte-equal", ["C30"], "2 <= 2", op("lessThanOrEqual", 2), res({ v: 2 }), "true"],
		["op-lte-false", ["C30"], "3 <= 2 is false", op("lessThanOrEqual", 2), res({ v: 3 }), "false"],
		[
			"op-lte-unknown",
			["C30"],
			"null <= 2 is unknown",
			op("lessThanOrEqual", 2),
			res({ v: null }),
			"unknown",
		],
		["op-gt-true", ["C30"], "3 > 2", op("greaterThan", 2), res({ v: 3 }), "true"],
		[
			"op-gt-unknown",
			["C30"],
			"an array > 2 is unknown",
			op("greaterThan", 2),
			res({ v: [3] }),
			"unknown",
		],
		["op-gte-true", ["C30"], '"b" >= "b"', op("greaterThanOrEqual", "b"), res({ v: "b" }), "true"],
		[
			"op-gte-false",
			["C30"],
			"1 >= 2 is false",
			op("greaterThanOrEqual", 2),
			res({ v: 1 }),
			"false",
		],
		[
			"op-gte-unknown",
			["C30"],
			"an object >= 2 is unknown",
			op("greaterThanOrEqual", 2),
			res({ v: {} }),
			"unknown",
		],
		[
			"op-lt-string",
			["C30", "H8"],
			'"B" < "a" by code unit',
			op("lessThan", "a"),
			res({ v: "B" }),
			"true",
		],
		[
			"op-lt-code-unit",
			["C30", "H8"],
			"U+1F600 sorts before U+FF5E by code unit",
			op("lessThan", FULLWIDTH_TILDE),
			res({ v: EMOJI }),
			"true",
		],
		[
			"op-gt-code-unit",
			["C30", "H8"],
			"U+FF5E sorts after U+1F600 by code unit",
			op("greaterThan", EMOJI),
			res({ v: FULLWIDTH_TILDE }),
			"true",
		],
		[
			"op-lt-mixed-string-number",
			["C30"],
			"a string compared with a number is unknown",
			op("lessThan", 2),
			res({ v: "1" }),
			"unknown",
		],
		[
			"op-lt-mixed-number-string",
			["C30"],
			"a number compared with a string is unknown",
			op("lessThan", "2"),
			res({ v: 1 }),
			"unknown",
		],
		[
			"op-lt-dynamic-boolean",
			["C30", "C6"],
			"a dynamic boolean operand is unknown",
			dyn("lessThan"),
			{ resource: { v: 1 }, context: { o: true } },
			"unknown",
		],
		[
			"op-lt-boolean-fact",
			["C30"],
			"a boolean fact is unknown",
			op("lessThan", 1),
			res({ v: true }),
			"unknown",
		],
		[
			"op-lt-negative-zero",
			["C30", "H10", "H4"],
			"-0 < 0 is false",
			op("lessThan", 0),
			res({ v: raw("-0") }),
			"false",
			["settling:negative-zero"],
		],
		[
			"op-lte-negative-zero",
			["C30", "H10", "H4"],
			"-0 <= 0",
			op("lessThanOrEqual", 0),
			res({ v: raw("-0") }),
			"true",
			["settling:negative-zero"],
		],
		[
			"op-gt-negative-zero",
			["C30", "H10", "H4"],
			"0 > -0 is false",
			op("greaterThan", raw("-0")),
			res({ v: 0 }),
			"false",
			["settling:negative-zero"],
		],
		[
			"op-gt-subnormal",
			["C30", "H3"],
			"5e-324 > 0",
			op("greaterThan", 0),
			res({ v: raw("5e-324") }),
			"true",
			["settling:underflow"],
		],
		[
			"op-gt-unsafe-rounding",
			["C30", "H1"],
			"9007199254740993 > 9007199254740992 is false after rounding",
			op("greaterThan", 9007199254740992),
			res({ v: raw("9007199254740993") }),
			"false",
			["settling:unsafe-integer"],
		],
		[
			"op-lt-missing",
			["C30", "C22"],
			"ordering on a missing fact is unknown",
			op("lessThan", 1),
			res({}),
			"unknown",
		],
		[
			"op-exists-present",
			["C31"],
			"exists on a present fact is true",
			leaf("resource.v", "exists"),
			res({ v: 1 }),
			"true",
		],
		[
			"op-exists-absent",
			["C31"],
			"exists on an absent fact is false, not unknown",
			leaf("resource.v", "exists"),
			res({}),
			"false",
		],
		[
			"op-exists-false-absent",
			["C31"],
			"exists:false on an absent fact is true",
			leaf("resource.v", "exists", false),
			res({}),
			"true",
		],
		[
			"op-exists-false-present",
			["C31"],
			"exists:false on a present fact is false",
			leaf("resource.v", "exists", false),
			res({ v: 1 }),
			"false",
		],
		[
			"op-exists-null",
			["C31", "C32"],
			"a present null exists",
			leaf("resource.v", "exists"),
			res({ v: null }),
			"true",
		],
		[
			"op-exists-own-only",
			["C31", "C22"],
			"prototype members do not exist",
			leaf("resource.v.toString", "exists"),
			res({ v: {} }),
			"false",
		],
		[
			"op-exists-reserved",
			["C31", "C22"],
			"subject.id always exists",
			leaf("subject.id", "exists"),
			{},
			"true",
		],
		[
			"lg-all-true",
			["C23"],
			"all of true, true is true",
			{ all: [T, T] },
			res(TRUTH_FACTS),
			"true",
		],
		[
			"lg-all-false",
			["C23"],
			"all with a false is false",
			{ all: [T, F] },
			res(TRUTH_FACTS),
			"false",
		],
		[
			"lg-all-unknown",
			["C23"],
			"all of true, unknown is unknown",
			{ all: [T, U] },
			res(TRUTH_FACTS),
			"unknown",
		],
		[
			"lg-all-false-unknown",
			["C23"],
			"all with false and unknown is false",
			{ all: [F, U] },
			res(TRUTH_FACTS),
			"false",
		],
		[
			"lg-all-unknown-false",
			["C23"],
			"all's false wins regardless of order",
			{ all: [U, F] },
			res(TRUTH_FACTS),
			"false",
		],
		["lg-any-true", ["C23"], "any with a true is true", { any: [F, T] }, res(TRUTH_FACTS), "true"],
		[
			"lg-any-false",
			["C23"],
			"any of false, false is false",
			{ any: [F, F] },
			res(TRUTH_FACTS),
			"false",
		],
		[
			"lg-any-unknown",
			["C23"],
			"any of false, unknown is unknown",
			{ any: [F, U] },
			res(TRUTH_FACTS),
			"unknown",
		],
		[
			"lg-any-unknown-true",
			["C23"],
			"any's true wins regardless of order",
			{ any: [U, T] },
			res(TRUTH_FACTS),
			"true",
		],
		[
			"lg-none-true",
			["C23"],
			"none of false, false is true",
			{ none: [F, F] },
			res(TRUTH_FACTS),
			"true",
		],
		[
			"lg-none-false",
			["C23"],
			"none with a true is false",
			{ none: [F, T] },
			res(TRUTH_FACTS),
			"false",
		],
		[
			"lg-none-unknown",
			["C23"],
			"none of false, unknown is unknown",
			{ none: [F, U] },
			res(TRUTH_FACTS),
			"unknown",
		],
		[
			"lg-none-unknown-true",
			["C23"],
			"none's true wins regardless of order",
			{ none: [U, T] },
			res(TRUTH_FACTS),
			"false",
		],
		["lg-not-true", ["C23"], "not true is false", { not: T }, res(TRUTH_FACTS), "false"],
		["lg-not-false", ["C23"], "not false is true", { not: F }, res(TRUTH_FACTS), "true"],
		["lg-not-unknown", ["C23"], "not unknown is unknown", { not: U }, res(TRUTH_FACTS), "unknown"],
		[
			"lg-nested",
			["C23"],
			"not(all[any[F,T], none[F]]) is false",
			{ not: { all: [{ any: [F, T] }, { none: [F] }] } },
			res(TRUTH_FACTS),
			"false",
		],
	];
	for (const [id, statements, claim, where, facts, truth, tags] of rows)
		book.probe(id, statements, claim, where, facts, truth, tags ?? []);
}

function repeated<T>(count: number, make: (index: number) => T): T[] {
	return Array.from({ length: count }, (_unused, index) => make(index));
}

function limitVectors(book: VectorBook): void {
	const allowed = decision("ALLOWED");
	const lim = (
		id: string,
		statements: readonly string[],
		claim: string,
		spec: CheckSpec,
		expect: Expectation,
		name: string,
		side: string,
	) => book.add(id, statements, claim, check(spec), expect, [`limit:${name}`, `boundary:${side}`]);
	const context = (value: JsonObject): CheckSpec => ({ bindingExtra: { context: value } });
	lim(
		"lim-string-513-context",
		["C8"],
		"513 code units (256 non-BMP + 1) exceed the string limit.",
		context({ s: `${EMOJI.repeat(256)}a` }),
		decision("INVALID_REQUEST"),
		"string",
		"one-past",
	);
	lim(
		"lim-string-514-context",
		["C8", "H9"],
		"257 non-BMP characters are 514 code units and exceed the limit.",
		context({ s: EMOJI.repeat(257) }),
		decision("INVALID_REQUEST"),
		"string",
		"one-past",
	);
	lim(
		"lim-string-513-resource",
		["C8"],
		"A 513-unit resource attribute denies RESOURCE_MISMATCH.",
		{ attributes: { s: `${EMOJI.repeat(256)}a` } },
		decision("RESOURCE_MISMATCH"),
		"string",
		"one-past",
	);
	lim(
		"lim-string-514-subject",
		["C8"],
		"A 514-unit subject attribute denies INVALID_SUBJECT.",
		{
			binding: {
				subject: { ...ALICE, attributes: { s: EMOJI.repeat(257) } },
				assignments: [assignment("r")],
			},
		},
		decision("INVALID_SUBJECT"),
		"string",
		"one-past",
	);
	const literalRole = (value: string) => ({
		r: role([{ ...ALLOW_READ, where: leaf("context.s", "equals", value) }]),
	});
	lim(
		"lim-string-literal-512",
		["C8", "C6"],
		"A 512-unit literal is admitted and compared.",
		{ roles: literalRole("x".repeat(512)), ...context({ s: "x".repeat(512) }) },
		allowed,
		"string",
		"exact",
	);
	lim(
		"lim-string-literal-513",
		["C8", "C6"],
		"A 513-unit literal rejects the policy.",
		{ roles: literalRole("x".repeat(513)) },
		REJECTED,
		"string",
		"one-past",
	);
	lim(
		"lim-version-512",
		["C1", "C8"],
		"A 512-character version is valid.",
		{ policy: { ...policy({ r: role([ALLOW_READ]) }), version: "v".repeat(512) } },
		allowed,
		"string",
		"exact",
	);
	lim(
		"lim-version-513",
		["C1", "C8"],
		"A 513-character version rejects the policy.",
		{ policy: { ...policy({ r: role([ALLOW_READ]) }), version: "v".repeat(513) } },
		REJECTED,
		"string",
		"one-past",
	);
	const idSubject = (id: string) => ({ type: "user", id });
	const idBinding = (subjectId: string, assignmentId = subjectId) => ({
		binding: {
			subject: idSubject(subjectId),
			assignments: [assignment("r", DOC, "self", idSubject(assignmentId))],
		},
	});
	lim(
		"lim-id-128",
		["C11", "H9"],
		"A 128-unit id (64 non-BMP characters) is admitted.",
		idBinding(EMOJI.repeat(64)),
		allowed,
		"id",
		"exact",
	);
	lim(
		"lim-id-129",
		["C11"],
		"A 129-unit id (64 non-BMP + 1) is rejected.",
		idBinding(`${EMOJI.repeat(64)}a`, "alice"),
		decision("INVALID_SUBJECT"),
		"id",
		"one-past",
	);
	lim(
		"lim-id-130",
		["C11"],
		"A 130-unit id (65 non-BMP) is rejected.",
		idBinding(EMOJI.repeat(65), "alice"),
		decision("INVALID_SUBJECT"),
		"id",
		"one-past",
	);
	const longDoc = (id: string) => ({ type: "doc", id });
	lim(
		"lim-id-resource-128",
		["C16"],
		"A 128-unit resource id is admitted.",
		{
			resource: resource({}, longDoc("r".repeat(128))),
			assignments: [assignment("r", longDoc("r".repeat(128)))],
		},
		allowed,
		"id",
		"exact",
	);
	lim(
		"lim-id-resource-129",
		["C16"],
		"A 129-unit resource id denies RESOURCE_MISMATCH.",
		{ resource: resource({}, longDoc("r".repeat(129))) },
		decision("RESOURCE_MISMATCH"),
		"id",
		"one-past",
	);
	const longType = `r${"x".repeat(127)}`;
	const longAction = `a${"y".repeat(127)}`;
	const longPermission = `${longType}:${longAction}`;
	lim(
		"lim-permission-257",
		["C14", "C4"],
		"A 257-character permission (128-character names) is valid end to end.",
		{
			policy: policy(
				{ r: { scope: longType, rules: [{ effect: "allow", permission: longPermission }] } },
				{ [longType]: { actions: [longAction] } },
			),
			assignments: [assignment("r", { type: longType, id: "x" })],
			resource: { ref: { type: longType, id: "x" }, ancestors: [], attributes: {} },
			permission: longPermission,
		},
		allowed,
		"permission",
		"exact",
	);
	lim(
		"lim-name-129",
		["C2"],
		"A 129-character resource type name rejects the policy.",
		{
			policy: policy(
				{ r: role([ALLOW_READ]) },
				{ ...RESOURCES, [`r${"x".repeat(128)}`]: { actions: ["read"] } },
			),
		},
		REJECTED,
		"name",
		"one-past",
	);
	const keys = (count: number) =>
		Object.fromEntries(repeated(count, (index) => [`k${index}`, index]));
	lim(
		"lim-keys-64",
		["C8", "C9"],
		"A 64-key context is admitted.",
		context(keys(64)),
		allowed,
		"keys",
		"exact",
	);
	lim(
		"lim-keys-65",
		["C8", "C9"],
		"A 65-key context denies INVALID_REQUEST.",
		context(keys(65)),
		decision("INVALID_REQUEST"),
		"keys",
		"one-past",
	);
	lim(
		"lim-array-128",
		["C8", "C9"],
		"A 128-element context array is admitted.",
		context({ xs: repeated(128, () => 0) }),
		allowed,
		"array",
		"exact",
	);
	lim(
		"lim-array-129",
		["C8", "C9"],
		"A 129-element context array denies INVALID_REQUEST.",
		context({ xs: repeated(129, () => 0) }),
		decision("INVALID_REQUEST"),
		"array",
		"one-past",
	);
	const nodes = (last: number) =>
		Object.fromEntries([
			...repeated(7, (index) => [`k${index}`, repeated(127, () => 0)]),
			["k7", repeated(last, () => 0)],
		]);
	lim(
		"lim-nodes-1024",
		["C8", "C9"],
		"A 1,024-node context is admitted.",
		context(nodes(126)),
		allowed,
		"nodes",
		"exact",
	);
	lim(
		"lim-nodes-1025",
		["C8", "C9"],
		"A 1,025-node context denies INVALID_REQUEST.",
		context(nodes(127)),
		decision("INVALID_REQUEST"),
		"nodes",
		"one-past",
	);
	lim(
		"lim-depth-context-16",
		["C8", "C9"],
		"Context nesting to snapshot depth 16 is admitted.",
		context(nest(16, 1) as JsonObject),
		allowed,
		"depth",
		"exact",
	);
	lim(
		"lim-depth-context-17",
		["C8", "C9"],
		"Context nesting to depth 17 denies INVALID_REQUEST.",
		context(nest(17, 1) as JsonObject),
		decision("INVALID_REQUEST"),
		"depth",
		"one-past",
	);
	lim(
		"lim-depth-resource-16",
		["C8", "C16"],
		"Resource attributes reaching snapshot depth 16 are admitted.",
		{ attributes: nest(15, 1) as JsonObject },
		allowed,
		"depth",
		"exact",
	);
	lim(
		"lim-depth-resource-17",
		["C8", "C16"],
		"Resource attributes reaching depth 17 deny RESOURCE_MISMATCH.",
		{ attributes: nest(16, 1) as JsonObject },
		decision("RESOURCE_MISMATCH"),
		"depth",
		"one-past",
	);
	lim(
		"lim-depth-subject-16",
		["C8", "C11"],
		"Subject attributes reaching snapshot depth 16 are admitted.",
		{ binding: { subject: { ...ALICE, attributes: nest(15, 1) }, assignments: [assignment("r")] } },
		allowed,
		"depth",
		"exact",
	);
	lim(
		"lim-depth-subject-17",
		["C8", "C11"],
		"Subject attributes reaching depth 17 deny INVALID_SUBJECT.",
		{ binding: { subject: { ...ALICE, attributes: nest(16, 1) }, assignments: [assignment("r")] } },
		decision("INVALID_SUBJECT"),
		"depth",
		"one-past",
	);
	const literal = (value: Value) => ({
		r: role([{ ...ALLOW_READ, where: leaf("context.x", "equals", value) }]),
	});
	lim(
		"lim-depth-literal-16",
		["C8", "C6"],
		"A literal of depth 16 compiles (and is false against a scalar fact).",
		{ roles: literal(nest(16, 1)), ...context({ x: 1 }) },
		decision("NOT_GRANTED"),
		"depth",
		"exact",
	);
	lim(
		"lim-depth-literal-17",
		["C8", "C6"],
		"A literal of depth 17 rejects the policy.",
		{ roles: literal(nest(17, 1)) },
		REJECTED,
		"depth",
		"one-past",
	);
	const nots = (count: number) => {
		let node: Value = T;
		for (let index = 0; index < count; index += 1) node = { not: node };
		return node;
	};
	lim(
		"lim-condition-depth-16",
		["C5", "C23"],
		"Sixteen nested nots compile and evaluate (even count: true).",
		{ roles: { r: role([{ ...ALLOW_READ, where: nots(16) }]) }, attributes: TRUTH_FACTS },
		allowed,
		"condition-depth",
		"exact",
	);
	lim(
		"lim-condition-depth-17",
		["C5"],
		"Seventeen nested conditions reject the policy.",
		{ roles: { r: role([{ ...ALLOW_READ, where: nots(17) }]) } },
		REJECTED,
		"condition-depth",
		"one-past",
	);
	lim(
		"lim-depth-policy-55",
		["C9", "C5"],
		"A policy one level deeper than the deepest valid one is rejected.",
		{ roles: { r: role([ALLOW_READ, { ...DENY_READ, where: deepestCondition(nest(17, [])) }]) } },
		REJECTED,
		"policy-depth",
		"one-past",
	);
	const segments = (count: number) => repeated(count, () => "a").join(".");
	lim(
		"lim-fact-path-16",
		["C5", "C22"],
		"A 16-segment fact path resolves through a depth-16 context.",
		{
			roles: { r: role([{ ...ALLOW_READ, where: leaf(`context.${segments(16)}`, "equals", 1) }]) },
			...context(nest(16, 1) as JsonObject),
		},
		allowed,
		"depth",
		"exact",
	);
	lim(
		"lim-fact-path-17",
		["C5"],
		"A 17-segment fact path rejects the policy.",
		{ roles: { r: role([{ ...ALLOW_READ, where: leaf(`context.${segments(17)}`, "exists") }]) } },
		REJECTED,
		"depth",
		"one-past",
	);
	lim(
		"lim-field-path-16",
		["C14"],
		"A 16-segment request field is valid.",
		{ request: { permission: "doc:read", field: segments(16) } },
		allowed,
		"depth",
		"exact",
	);
	lim(
		"lim-field-path-17",
		["C14"],
		"A 17-segment request field denies INVALID_REQUEST.",
		{ request: { permission: "doc:read", field: segments(17) } },
		decision("INVALID_REQUEST"),
		"depth",
		"one-past",
	);
	const teams = (count: number) => repeated(count, (index) => ({ type: "team", id: `t${index}` }));
	lim(
		"lim-principals-64",
		["C12"],
		"64 principals are admitted.",
		{ bindingExtra: { principals: teams(64) } },
		allowed,
		"principals",
		"exact",
	);
	lim(
		"lim-principals-65",
		["C12"],
		"65 principals deny INVALID_SUBJECT.",
		{ bindingExtra: { principals: teams(65) } },
		decision("INVALID_SUBJECT"),
		"principals",
		"one-past",
	);
	lim(
		"lim-assignments-256",
		["C13", "C9"],
		"256 assignments (2,561 snapshot nodes) are admitted.",
		{ assignments: repeated(256, () => assignment("r")) },
		allowed,
		"assignments",
		"exact",
	);
	lim(
		"lim-assignments-257",
		["C13", "C9"],
		"257 assignments deny INVALID_ASSIGNMENT.",
		{ assignments: repeated(257, () => assignment("r")) },
		decision("INVALID_ASSIGNMENT"),
		"assignments",
		"one-past",
	);
	const chain = (types: number) =>
		Object.fromEntries(
			repeated(types, (index) => [
				`a${index}`,
				index === 0 ? { actions: ["read"] } : { parent: `a${index - 1}`, actions: ["read"] },
			]),
		);
	const top = (types: number) => `a${types - 1}`;
	const chainSpec = (types: number, ancestors: number): CheckSpec => ({
		policy: policy(
			{ r: { scope: top(types), rules: [{ effect: "allow", permission: `${top(types)}:read` }] } },
			chain(types),
		),
		assignments: [assignment("r", { type: top(types), id: "x" })],
		resource: {
			ref: { type: top(types), id: "x" },
			ancestors: repeated(ancestors, (index) => ({
				type: `a${types - 2 - index}`,
				id: `p${index}`,
			})),
			attributes: {},
		},
		permission: `${top(types)}:read`,
	});
	lim(
		"lim-ancestry-16",
		["C2", "C16"],
		"A 17-type chain and a 16-ancestor resource are admitted.",
		chainSpec(17, 16),
		allowed,
		"ancestry",
		"exact",
	);
	lim(
		"lim-ancestry-17-policy",
		["C2"],
		"An 18-type parent chain rejects the policy.",
		{
			...chainSpec(18, 17),
			permission: "a0:read",
			assignments: [],
			resource: { ref: { type: "a0", id: "x" }, ancestors: [], attributes: {} },
		},
		REJECTED,
		"ancestry",
		"one-past",
	);
	lim(
		"lim-ancestry-17-resource",
		["C16"],
		"17 ancestors deny RESOURCE_MISMATCH.",
		{
			...chainSpec(17, 16),
			resource: {
				ref: { type: "a16", id: "x" },
				ancestors: [
					...repeated(16, (index) => ({ type: `a${15 - index}`, id: `p${index}` })),
					{ type: "a0", id: "extra" },
				],
				attributes: {},
			},
		},
		decision("RESOURCE_MISMATCH"),
		"ancestry",
		"one-past",
	);
	const fields = (count: number) => repeated(count, (index) => `f${index}`);
	lim(
		"lim-fields-64",
		["C4"],
		"64 field patterns are valid.",
		{
			roles: { r: role([{ ...ALLOW_READ, fields: fields(64) }]) },
			request: { permission: "doc:read", field: "f63" },
		},
		allowed,
		"fields",
		"exact",
	);
	lim(
		"lim-fields-65",
		["C4"],
		"65 field patterns reject the policy.",
		{ roles: { r: role([{ ...ALLOW_READ, fields: fields(65) }]) } },
		REJECTED,
		"fields",
		"one-past",
	);
	lim(
		"lim-condition-nodes-256",
		["C5"],
		"A 256-node condition compiles.",
		{
			roles: { r: role([{ ...ALLOW_READ, where: { all: repeated(255, () => T) } }]) },
			attributes: TRUTH_FACTS,
		},
		allowed,
		"condition-nodes",
		"exact",
	);
	lim(
		"lim-condition-nodes-257",
		["C5"],
		"A 257-node condition rejects the policy.",
		{ roles: { r: role([{ ...ALLOW_READ, where: { all: repeated(256, () => T) } }]) } },
		REJECTED,
		"condition-nodes",
		"one-past",
	);
	lim(
		"lim-literal-array-128",
		["C6", "C8"],
		"A 128-element literal array compiles.",
		{
			roles: {
				r: role([
					{
						...ALLOW_READ,
						where: leaf(
							"resource.v",
							"oneOf",
							repeated(128, (index) => index),
						),
					},
				]),
			},
			attributes: { v: 127 },
		},
		allowed,
		"array",
		"exact",
	);
	lim(
		"lim-literal-array-129",
		["C6", "C8"],
		"A 129-element literal array rejects the policy.",
		{
			roles: {
				r: role([
					{
						...ALLOW_READ,
						where: leaf(
							"resource.v",
							"oneOf",
							repeated(129, (index) => index),
						),
					},
				]),
			},
		},
		REJECTED,
		"array",
		"one-past",
	);
	lim(
		"lim-literal-keys-65",
		["C6", "C8"],
		"A 65-key literal object rejects the policy.",
		{ roles: { r: role([{ ...ALLOW_READ, where: leaf("resource.v", "equals", keys(65)) }]) } },
		REJECTED,
		"keys",
		"one-past",
	);
	lim(
		"lim-literal-nodes-1025",
		["C6", "C8"],
		"A 1,025-node literal rejects the policy.",
		{
			roles: {
				r: role([{ ...ALLOW_READ, where: leaf("resource.v", "equals", literalWithNodes(1025)) }]),
			},
		},
		REJECTED,
		"nodes",
		"one-past",
	);
	const rules = (count: number) => repeated(count, () => ALLOW_READ);
	lim(
		"lim-rules-256",
		["C3"],
		"256 rules in one role are valid.",
		{ roles: { r: role(rules(256)) } },
		allowed,
		"rules",
		"exact",
	);
	lim(
		"lim-rules-257",
		["C3"],
		"257 rules in one role reject the policy.",
		{ roles: { r: role(rules(257)) } },
		REJECTED,
		"rules",
		"one-past",
	);
	const sixteen = (extra: JsonObject = {}) => ({
		...Object.fromEntries(repeated(15, (index) => [`r${index}`, role(rules(256))])),
		top: role(rules(256), { inherits: repeated(15, (index) => `r${index}`) }),
		...extra,
	});
	lim(
		"lim-total-rules-4096",
		["C7", "C18"],
		"4,096 direct rules compile, and one role reaches 4,096 effective rules.",
		{ roles: sixteen(), assignments: [assignment("top")] },
		decision("ALLOWED"),
		"total-rules",
		"exact",
	);
	lim(
		"lim-total-rules-4097",
		["C7"],
		"4,097 direct rules reject the policy.",
		{ roles: sixteen({ extra: role(rules(1)) }), assignments: [assignment("top")] },
		REJECTED,
		"total-rules",
		"one-past",
	);
	const roles = (count: number) =>
		Object.fromEntries(
			repeated(count, (index) => [`r${index}`, role(index === 0 ? [ALLOW_READ] : [])]),
		);
	lim(
		"lim-roles-128",
		["C3"],
		"128 roles are valid.",
		{ roles: roles(128), assignments: [assignment("r0")] },
		allowed,
		"roles",
		"exact",
	);
	lim(
		"lim-roles-129",
		["C3"],
		"129 roles reject the policy.",
		{ roles: roles(129), assignments: [assignment("r0")] },
		REJECTED,
		"roles",
		"one-past",
	);
	const resources = (count: number) => ({
		...RESOURCES,
		...Object.fromEntries(repeated(count - 3, (index) => [`x${index}`, { actions: ["read"] }])),
	});
	lim(
		"lim-resources-128",
		["C2"],
		"128 resource types are valid.",
		{ policy: policy({ r: role([ALLOW_READ]) }, resources(128)) },
		allowed,
		"resources",
		"exact",
	);
	lim(
		"lim-resources-129",
		["C2"],
		"129 resource types reject the policy.",
		{ policy: policy({ r: role([ALLOW_READ]) }, resources(129)) },
		REJECTED,
		"resources",
		"one-past",
	);
	const actions = (count: number) => ({
		...RESOURCES,
		doc: { parent: "ws", actions: ["read", ...repeated(count - 1, (index) => `x${index}`)] },
	});
	lim(
		"lim-actions-128",
		["C2"],
		"128 actions on one resource are valid.",
		{ policy: policy({ r: role([ALLOW_READ]) }, actions(128)) },
		allowed,
		"array",
		"exact",
	);
	lim(
		"lim-actions-129",
		["C2"],
		"129 actions reject the policy.",
		{ policy: policy({ r: role([ALLOW_READ]) }, actions(129)) },
		REJECTED,
		"array",
		"one-past",
	);
	const weight = (extra: JsonObject = {}) => ({
		base: role(rules(256)),
		...Object.fromEntries(repeated(63, (index) => [`i${index}`, role([], { inherits: ["base"] })])),
		...extra,
	});
	lim(
		"lim-weight-16384",
		["C7", "C18"],
		"A compiled weight of exactly 16,384 is valid.",
		{ roles: weight(), assignments: [assignment("base")] },
		allowed,
		"compiled-weight",
		"exact",
	);
	lim(
		"lim-weight-16385",
		["C7"],
		"A compiled weight of 16,385 rejects the policy.",
		{ roles: weight({ last: role(rules(1)) }), assignments: [assignment("base")] },
		REJECTED,
		"compiled-weight",
		"one-past",
	);
	const heavy = (last: number) => ({
		policy: {
			resources: { d: { actions: ["r"] } },
			roles: {
				x: {
					scope: "d",
					rules: [
						...repeated(31, () => ({
							effect: "allow",
							permission: "d:r",
							where: leaf("subject.a", "equals", literalWithNodes(1024)),
						})),
						{
							effect: "allow",
							permission: "d:r",
							where: leaf("subject.a", "equals", literalWithNodes(last)),
						},
					],
				},
			},
		},
		assignments: [],
		resource: { ref: { type: "d", id: "x" }, ancestors: [], attributes: {} },
		permission: "d:r",
	});
	lim(
		"lim-policy-nodes-32768",
		["C9", "C8"],
		"A policy of exactly 32,768 snapshot nodes (with 1,024-node literals) compiles.",
		heavy(823),
		decision("NOT_GRANTED"),
		"policy-nodes",
		"exact",
	);
	lim(
		"lim-policy-nodes-32769",
		["C9"],
		"A policy of 32,769 snapshot nodes is rejected.",
		heavy(824),
		REJECTED,
		"policy-nodes",
		"one-past",
	);
}

const OPERATOR_STATEMENT: Readonly<Record<ValueOperatorName, string>> = {
	equals: "C24",
	notEquals: "C24",
	oneOf: "C25",
	noneOf: "C25",
	contains: "C26",
	containsAll: "C27",
	sizeEquals: "C28",
	startsWith: "C29",
	endsWith: "C29",
	lessThan: "C30",
	lessThanOrEqual: "C30",
	greaterThan: "C30",
	greaterThanOrEqual: "C30",
	exists: "C31",
};

/**
 * R15 / R23 operator matrix, from the authored tables in matrix.ts: every operand operator against
 * every actual x resolved-operand JSON type through dynamic facts (resource.v against context.o);
 * missing facts and missing operand facts; exists on every type and on a missing fact; and every
 * operator x literal type at compilation (C6), separately from runtime truth.
 */
function matrixVectors(book: VectorBook): void {
	const dynamic = (operator: string) => leaf("resource.v", operator, { fact: "context.o" });
	for (const operator of OPERAND_OPERATORS) {
		const name = operator.toLowerCase();
		const statement = OPERATOR_STATEMENT[operator];
		for (const actual of JSON_TYPES)
			for (const operand of JSON_TYPES) {
				const truth = matrixTruth(operator, actual, operand);
				book.probe(
					`mx-${name}-${actual}-${operand}`,
					[statement, "C6", "C22"],
					`${operator} on a ${actual} fact with a ${operand} fact operand is ${truth}`,
					dynamic(operator),
					{
						resource: { v: ACTUAL_SAMPLES[actual] },
						context: { o: operandSample(operator, operand) },
					},
					truth,
					["matrix:type"],
				);
			}
		const accepted = LITERAL_ACCEPTS[operator];
		const literalType = accepted[accepted.length - 1] ?? "string";
		const missing = [statement, "C22", "C32"];
		book.probe(
			`mv-${name}-fact-missing-literal`,
			missing,
			`${operator} on a missing fact with a literal operand is unknown`,
			leaf("resource.v", operator, LITERAL_SAMPLES[literalType]),
			{ resource: {} },
			MISSING_TRUTH.factMissingLiteral,
			["matrix:missing"],
		);
		book.probe(
			`mv-${name}-fact-missing-operand-fact`,
			[...missing, "C6"],
			`${operator} on a missing fact with a present fact operand is unknown`,
			dynamic(operator),
			{ resource: {}, context: { o: operandSample(operator, literalType) } },
			MISSING_TRUTH.factMissingOperandFact,
			["matrix:missing"],
		);
		book.probe(
			`mv-${name}-operand-fact-missing`,
			[...missing, "C6"],
			`${operator} on a present fact with a missing fact operand is unknown`,
			dynamic(operator),
			{ resource: { v: ACTUAL_SAMPLES[literalType] }, context: {} },
			MISSING_TRUTH.operandFactMissing,
			["matrix:missing"],
		);
	}
	for (const actual of JSON_TYPES)
		book.probe(
			`mx-exists-${actual}`,
			["C31", "C22"],
			`exists on a present ${actual} fact is true`,
			leaf("resource.v", "exists"),
			{ resource: { v: ACTUAL_SAMPLES[actual] } },
			MISSING_TRUTH.existsPresent,
			["matrix:type"],
		);
	book.probe(
		"mv-exists-fact-missing",
		["C31", "C22", "C32"],
		"exists on a missing fact is false",
		leaf("resource.v", "exists"),
		{ resource: {} },
		MISSING_TRUTH.existsMissing,
		["matrix:missing"],
	);
	for (const operator of VALUE_OPERATORS) {
		const name = operator.toLowerCase();
		const statements = ["C6", operator === "exists" ? "C5" : OPERATOR_STATEMENT[operator]];
		for (const literal of JSON_TYPES) {
			const accepted = LITERAL_ACCEPTS[operator].includes(literal);
			const input = check({
				roles: {
					r: role([
						{ ...ALLOW_READ, where: leaf("resource.v", operator, LITERAL_SAMPLES[literal]) },
					]),
				},
			});
			const tags = ["validation:literal-operand", `literal:${literal}`];
			book.add(
				`lt-${name}-${literal}`,
				statements,
				accepted
					? `${operator} compiles with a ${literal} literal; the missing fact leaves it unmatched`
					: `${operator} with a ${literal} literal rejects the policy`,
				input,
				accepted ? decision("NOT_GRANTED") : REJECTED,
				accepted ? tags : [...tags, `rejects:${name}`],
			);
		}
	}
}

function canonicalVectors(book: VectorBook): void {
	const basic = {
		version: "2.0",
		resources: { doc: { actions: ["read", "update"] } },
		roles: { viewer: { scope: "doc", rules: [{ permission: "doc:read", effect: "allow" }] } },
	};
	const basicJson =
		'{"resources":{"doc":{"actions":["read","update"]}},"roles":{"viewer":{"rules":[{"effect":"allow","permission":"doc:read"}],"scope":"doc"}}}';
	book.add(
		"c-basic",
		["C33", "W14", "W18"],
		"Canonical bytes sort keys, keep array order, and omit version.",
		policyEnvelope(basic),
		canonical(basicJson),
		["canonical:bytes"],
	);
	book.add(
		"c-version-absent",
		["C33", "C1"],
		"The same policy without version has the same bytes.",
		policyEnvelope({ resources: basic.resources, roles: basic.roles }),
		canonical(basicJson),
		["canonical:bytes"],
	);
	book.add(
		"c-key-order",
		["C33", "H12"],
		"Keys sort by UTF-16 code unit: uppercase first.",
		policyEnvelope({
			resources: { b: { actions: ["x"] }, a: { actions: ["y"] }, B: { actions: ["z"] } },
			roles: { b: { scope: "b", rules: [] }, A: { scope: "a", rules: [] } },
		}),
		canonical(
			'{"resources":{"B":{"actions":["z"]},"a":{"actions":["y"]},"b":{"actions":["x"]}},"roles":{"A":{"rules":[],"scope":"a"},"b":{"rules":[],"scope":"b"}}}',
		),
		["canonical:bytes"],
	);
	const rich = {
		resources: { org: { actions: ["read"] }, doc: { parent: "org", actions: ["read", "update"] } },
		roles: {
			editor: {
				scope: "doc",
				inherits: ["base"],
				rules: [
					{
						effect: "deny",
						permission: "doc:*",
						where: { not: { fact: "subject.id", operator: "exists" } },
					},
				],
			},
			base: {
				scope: "doc",
				rules: [{ effect: "allow", permission: "doc:read", fields: ["title", "meta.*"] }],
			},
		},
	};
	book.add(
		"c-structure",
		["C33"],
		"Parents, inherits, fields and conditions serialize in canonical order.",
		policyEnvelope(rich),
		canonical(
			'{"resources":{"doc":{"actions":["read","update"],"parent":"org"},"org":{"actions":["read"]}},"roles":{"base":{"rules":[{"effect":"allow","fields":["title","meta.*"],"permission":"doc:read"}],"scope":"doc"},"editor":{"inherits":["base"],"rules":[{"effect":"deny","permission":"doc:*","where":{"not":{"fact":"subject.id","operator":"exists"}}}],"scope":"doc"}}}',
		),
		["canonical:bytes"],
	);
	const literalPolicy = (operator: string, value: Value) => ({
		resources: { doc: { actions: ["read"] } },
		roles: {
			r: {
				scope: "doc",
				rules: [
					{
						effect: "allow",
						permission: "doc:read",
						where: { fact: "resource.v", operator, value },
					},
				],
			},
		},
	});
	const literalJson = (operator: string, value: string) =>
		`{"resources":{"doc":{"actions":["read"]}},"roles":{"r":{"rules":[{"effect":"allow","permission":"doc:read","where":{"fact":"resource.v","operator":"${operator}","value":${value}}}],"scope":"doc"}}}`;
	const cases: readonly [string, readonly string[], string, string, string, string, string?][] = [
		[
			"c-negative-zero",
			["C33", "C8", "H4", "H11"],
			"-0 serializes as 0.",
			"equals",
			"-0",
			"0",
			"settling:negative-zero",
		],
		[
			"c-negative-zero-spellings",
			["C33", "C8", "H3", "H4"],
			"Every negative-zero spelling serializes as 0.",
			"oneOf",
			"[-0.0,-0e5,-1e-999,0e0]",
			"[0,0,0,0]",
			"settling:negative-zero",
		],
		[
			"c-underflow",
			["C33", "H3"],
			"An underflowing literal serializes as 0.",
			"equals",
			"1e-400",
			"0",
			"settling:underflow",
		],
		[
			"c-unsafe-integer",
			["C33", "H1"],
			"9007199254740993 serializes as its binary64 value.",
			"equals",
			"9007199254740993",
			"9007199254740992",
			"settling:unsafe-integer",
		],
		[
			"c-number-forms",
			["C33", "H1", "H11"],
			"Numbers serialize with Number::toString.",
			"oneOf",
			"[1.0,1e2,1E21,0.1,1e-7,5e-324,1.5e300,-2.50]",
			"[1,100,1e+21,0.1,1e-7,5e-324,1.5e+300,-2.5]",
		],
		[
			"c-lone-surrogate",
			["C33", "H5", "H11"],
			"An unpaired surrogate serializes as a lowercase \\u escape.",
			"equals",
			'"\\uD800"',
			'"\\ud800"',
			"settling:lone-surrogate",
		],
		[
			"c-surrogate-pair-escaped",
			["C33", "H5", "H11"],
			"An escaped surrogate pair serializes as the raw character.",
			"equals",
			'"\\uD83D\\uDE00"',
			`"${EMOJI}"`,
		],
		[
			"c-non-ascii",
			["C33", "H11", "W14"],
			"Non-ASCII text stays raw; the digest covers its UTF-8.",
			"equals",
			`"${E_ACUTE}${EMOJI}"`,
			`"${E_ACUTE}${EMOJI}"`,
		],
		[
			"c-non-ascii-escaped",
			["C33", "H5", "H11"],
			"Escaped non-ASCII text serializes raw.",
			"equals",
			'"\\u00e9\\ud83d\\ude00"',
			`"${E_ACUTE}${EMOJI}"`,
		],
		[
			"c-escapes",
			["C33", "H11"],
			"Quotes, backslashes and controls use JSON.stringify escapes; / and DEL stay raw.",
			"equals",
			'"\\"\\\\\\/\\b\\f\\n\\r\\t\\u0001\\u001F\\u007F\\u2028"',
			ESCAPES_CANONICAL,
		],
		[
			"c-fact-operand",
			["C33", "C6"],
			"A fact operand serializes as written.",
			"equals",
			'{"fact":"subject.id"}',
			'{"fact":"subject.id"}',
		],
		[
			"c-literal-object",
			["C33"],
			"Literal object keys sort too.",
			"equals",
			'{"b":1,"a":[true,null]}',
			'{"a":[true,null],"b":1}',
		],
	];
	for (const [id, statements, claim, operator, input, output, tag] of cases)
		book.add(
			id,
			statements,
			claim,
			policyEnvelope(literalPolicy(operator, raw(input))),
			canonical(literalJson(operator, output)),
			["canonical:bytes", ...(tag === undefined ? [] : [tag])],
		);
	book.add(
		"c-rejected",
		["W15", "W14"],
		"An invalid policy is policy_rejected without a subcode.",
		policyEnvelope({ resources: RESOURCES, roles: {} }),
		REJECTED,
		["canonical:rejected"],
	);
	book.add(
		"c-rejected-literal",
		["W15", "C6"],
		"An invalid literal operand rejects canonicalization too.",
		policyEnvelope(literalPolicy("oneOf", [])),
		REJECTED,
		["canonical:rejected"],
	);
}

/** Build every vector and probe. Deterministic: the same source yields the same bytes. */
export function buildVectorSources(): {
	readonly vectors: VectorSource[];
	readonly probes: ProbeSource[];
} {
	rawTexts.clear();
	const book = new VectorBook();
	wireVectors(book);
	settlingVectors(book);
	validationVectors(book);
	precedenceVectors(book);
	procedureVectors(book);
	probeVectors(book);
	matrixVectors(book);
	limitVectors(book);
	canonicalVectors(book);
	return { vectors: book.vectors, probes: book.probes };
}
