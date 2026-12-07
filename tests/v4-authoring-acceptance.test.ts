/**
 * ROLEBOOK-87 acceptance tests for the optional `@rolebook/core/authoring` export.
 *
 * Every expectation here is derived from the frozen ROLEBOOK-87 specification (initial text, the
 * "R2 diagnostic precision (normative)" section and the two R3 statements that apply to 87), not
 * from the implementation. Where the specification is silent or ambiguous, no assertion is made.
 * The comment above each test or group quotes the words of the specification it enforces.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	canonicalPolicyJson,
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
	trustedResource,
} from "../src";
import {
	analyzePolicy,
	compilePolicy,
	defineFactSchema,
	FactSchemaError,
	toEditorDiagnostics,
	validateFacts,
} from "../src/authoring";

// Local structural views. The module's exported types are deliberately not used.
type Diag = {
	readonly severity: string;
	readonly code: string;
	readonly pointer: string;
	readonly message: string;
};
interface Outcome {
	readonly ok: boolean;
	readonly diagnostics: readonly Diag[];
	readonly truncated: boolean;
	readonly policy?: unknown;
}
interface SchemaFailure {
	readonly code: string;
	readonly diagnostics: readonly Diag[];
	readonly truncated: boolean;
	readonly message: string;
	readonly stack?: string;
}
interface SchemaHandle {
	readonly format: string;
	readonly version: number;
	readonly id: string;
	readonly facts: Readonly<
		Record<string, { readonly types: readonly unknown[]; readonly required: boolean }>
	>;
}
type Pair = readonly [string, string];

/** A distinctive literal planted in policies, facts and schemas. It must never reach output. */
const SECRET = "Zq7PlantedSecret9x";
const ERROR_CODES = [
	"INVALID_SCHEMA",
	"INVALID_POLICY",
	"UNKNOWN_FACT",
	"INCOMPATIBLE_OPERANDS",
	"INVALID_FACTS",
	"MISSING_REQUIRED_FACT",
	"FACT_TYPE_MISMATCH",
];
const WARNING_CODES = ["POSSIBLY_UNSUPPORTED_OPERANDS", "DUPLICATE_RULE"];
const DIAGNOSTIC_KEYS = ["code", "message", "pointer", "severity"];
const MAX_DIAGNOSTICS = 128;
const INVALID_DIAGNOSTICS = "Invalid diagnostics";

// --------------------------------------------------------------------------------------------
// Shared checks applied to every output
// --------------------------------------------------------------------------------------------

/** "Message text fixed per-code templates <=160units without interpolation". */
const templates = new Map<string, string>();

function deepFrozen(value: unknown, seen = new Set<object>()): boolean {
	if (value === null || typeof value !== "object") return true;
	if (seen.has(value)) return true;
	seen.add(value);
	if (!Object.isFrozen(value)) return false;
	for (const key of Reflect.ownKeys(value)) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (descriptor && "value" in descriptor && !deepFrozen(descriptor.value, seen)) return false;
	}
	return true;
}

function sortedOwnKeys(value: object): string[] {
	return Reflect.ownKeys(value)
		.map((key) => (typeof key === "symbol" ? `symbol:${String(key.description)}` : key))
		.sort();
}

function checkDiagnostic(value: unknown): Diag {
	expect(value !== null && typeof value === "object").toBe(true);
	const diagnostic = value as Diag;
	// "Diagnostic exact shape {severity,code,pointer,message}"
	expect(sortedOwnKeys(diagnostic)).toEqual(DIAGNOSTIC_KEYS);
	for (const key of DIAGNOSTIC_KEYS) {
		const descriptor = Object.getOwnPropertyDescriptor(diagnostic, key);
		expect(descriptor !== undefined && "value" in descriptor).toBe(true);
		expect(typeof descriptor?.value).toBe("string");
	}
	// "All output recursively frozen."
	expect(Object.isFrozen(diagnostic)).toBe(true);
	// "Errors: ... Warnings only POSSIBLY_UNSUPPORTED_OPERANDS,DUPLICATE_RULE."
	if (WARNING_CODES.includes(diagnostic.code)) expect(diagnostic.severity).toBe("warning");
	else {
		expect(ERROR_CODES).toContain(diagnostic.code);
		expect(diagnostic.severity).toBe("error");
	}
	// "Diagnostic messages <=160 UTF-16 units, pointers <=2048"
	expect(diagnostic.message.length).toBeLessThanOrEqual(160);
	expect(diagnostic.pointer.length).toBeLessThanOrEqual(2048);
	// "Pointers RFC6901": empty or "/"-prefixed, and "~" only as "~0" or "~1".
	expect(diagnostic.pointer === "" || diagnostic.pointer.startsWith("/")).toBe(true);
	expect(/~(?![01])/.test(diagnostic.pointer)).toBe(false);
	// "Messages static templates by code, never literals, raw values, exception text"
	expect(diagnostic.message).not.toContain(SECRET);
	expect(diagnostic.pointer).not.toContain(SECRET);
	const template = templates.get(diagnostic.code);
	if (template === undefined) templates.set(diagnostic.code, diagnostic.message);
	else expect(diagnostic.message).toBe(template);
	return diagnostic;
}

function checkOutcome(value: unknown, kind: "analysis" | "compile" | "facts"): Outcome {
	expect(value !== null && typeof value === "object").toBe(true);
	const outcome = value as Outcome;
	// "All output recursively frozen."
	expect(Object.isFrozen(outcome)).toBe(true);
	expect(typeof outcome.ok).toBe("boolean");
	expect(typeof outcome.truncated).toBe("boolean");
	// Result shapes from "Public API".
	if (kind === "compile" && outcome.ok)
		expect(sortedOwnKeys(outcome)).toEqual(["diagnostics", "ok", "policy", "truncated"]);
	else expect(sortedOwnKeys(outcome)).toEqual(["diagnostics", "ok", "truncated"]);
	expect(Array.isArray(outcome.diagnostics)).toBe(true);
	expect(Object.isFrozen(outcome.diagnostics)).toBe(true);
	// "Maximum128 diagnostics with truncated true only if further recordable diagnostic omitted"
	expect(outcome.diagnostics.length).toBeLessThanOrEqual(MAX_DIAGNOSTICS);
	if (outcome.truncated) expect(outcome.diagnostics.length).toBe(MAX_DIAGNOSTICS);
	for (const diagnostic of outcome.diagnostics) checkDiagnostic(diagnostic);
	// "ok iff no errors including omitted errors."
	const hasError = outcome.diagnostics.some((diagnostic) => diagnostic.severity === "error");
	if (hasError) expect(outcome.ok).toBe(false);
	if (!outcome.truncated) expect(outcome.ok).toBe(!hasError);
	if (kind === "compile" && outcome.ok) expect(deepFrozen(outcome.policy)).toBe(true);
	// "output <=1MiB UTF-8"
	expect(new TextEncoder().encode(JSON.stringify(outcome.diagnostics)).length).toBeLessThanOrEqual(
		1024 * 1024,
	);
	return outcome;
}

const define = (input: unknown): SchemaHandle =>
	defineFactSchema(input as never) as unknown as SchemaHandle;
const analyze = (policy: unknown, schema: unknown): Outcome =>
	checkOutcome(analyzePolicy(policy as never, schema as never), "analysis");
const compile = (policy: unknown, schema: unknown): Outcome =>
	checkOutcome(compilePolicy(policy as never, schema as never), "compile");
const validate = (schema: unknown, facts: unknown): Outcome =>
	checkOutcome(validateFacts(schema as never, facts as never), "facts");
const editor = (diagnostics: unknown): readonly Diag[] =>
	toEditorDiagnostics(diagnostics as never) as unknown as readonly Diag[];
const defineCore = (policy: unknown): RolebookPolicy =>
	definePolicy(policy as Parameters<typeof definePolicy>[0]) as unknown as RolebookPolicy;

const pairs = (outcome: { readonly diagnostics: readonly Diag[] }): Pair[] =>
	outcome.diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.pointer] as const);

/** Pointers in emission order with consecutive repeats collapsed (count per item is unspecified). */
const distinctPointers = (outcome: { readonly diagnostics: readonly Diag[] }): string[] =>
	outcome.diagnostics
		.map((diagnostic) => diagnostic.pointer)
		.filter((pointer, index, all) => index === 0 || all[index - 1] !== pointer);

let fixedSchemaErrorMessage: string | undefined;

/** defineFactSchema must throw FactSchemaError with code INVALID_SCHEMA and bounded diagnostics. */
function rejectSchema(input: unknown): SchemaFailure {
	let caught: unknown;
	let returned = false;
	try {
		define(input);
		returned = true;
	} catch (error) {
		caught = error;
	}
	expect(returned).toBe(false);
	expect(caught).toBeInstanceOf(FactSchemaError);
	expect(caught).toBeInstanceOf(Error);
	const failure = caught as SchemaFailure;
	expect(failure.code).toBe("INVALID_SCHEMA");
	expect(typeof failure.truncated).toBe("boolean");
	expect(Array.isArray(failure.diagnostics)).toBe(true);
	expect(Object.isFrozen(failure.diagnostics)).toBe(true);
	expect(failure.diagnostics.length).toBeGreaterThan(0);
	expect(failure.diagnostics.length).toBeLessThanOrEqual(MAX_DIAGNOSTICS);
	if (failure.truncated) expect(failure.diagnostics.length).toBe(MAX_DIAGNOSTICS);
	for (const diagnostic of failure.diagnostics) {
		checkDiagnostic(diagnostic);
		// "All schema diagnostic severities error."
		expect(diagnostic.code).toBe("INVALID_SCHEMA");
		expect(diagnostic.pointer === "" || diagnostic.pointer.startsWith("/facts/")).toBe(true);
	}
	// "Error class message fixed."
	if (fixedSchemaErrorMessage === undefined) fixedSchemaErrorMessage = failure.message;
	else expect(failure.message).toBe(fixedSchemaErrorMessage);
	expect(failure.message).not.toContain(SECRET);
	expect(String(failure.stack ?? "")).not.toContain(SECRET);
	return failure;
}

/** "snapshot/header/budget/root-shape faults -> one INVALID_SCHEMA empty pointer and stop" */
function rootFault(input: unknown): void {
	const failure = rejectSchema(input);
	expect(pairs(failure)).toEqual([["INVALID_SCHEMA", ""]]);
	expect(failure.truncated).toBe(false);
}

/** "collect declaration errors ... in sorted factpath order with /facts/escapedWholePath" */
function declarationFault(facts: Record<string, unknown>, pointer: string): void {
	const failure = rejectSchema(schemaInput(facts));
	expect(distinctPointers(failure)).toEqual([pointer]);
}

// --------------------------------------------------------------------------------------------
// Builders
// --------------------------------------------------------------------------------------------

const schemaInput = (facts: Record<string, unknown>, id = "acceptance") => ({
	format: "rolebook-fact-schema",
	version: 1,
	id,
	facts,
});
const schemaOf = (facts: Record<string, unknown>): SchemaHandle => define(schemaInput(facts));
const decl = (...types: unknown[]) => ({ types });
const required = (...types: unknown[]) => ({ types, required: true });

const RESOURCES = { doc: { actions: ["read", "update"] } };
const rule = (where?: unknown, extra: Record<string, unknown> = {}) => ({
	effect: "allow",
	permission: "doc:read",
	...extra,
	...(where === undefined ? {} : { where }),
});
const role = (rules: readonly unknown[], inherits?: readonly string[]) => ({
	scope: "doc",
	...(inherits === undefined ? {} : { inherits }),
	rules,
});
const policyOf = (roles: Record<string, unknown>, version?: string) => ({
	...(version === undefined ? {} : { version }),
	resources: RESOURCES,
	roles,
});
const whereOf = (where: unknown) => policyOf({ r: role([rule(where)]) });
const W = "/roles/r/rules/0/where";
const ghost = (name = "ghost") => ({ fact: `subject.${name}`, operator: "exists" });

/** Analyze and compile the same plain policy; both must report the same diagnostics. */
function policyPairs(policy: unknown, schema: unknown): Pair[] {
	const analysis = analyze(policy, schema);
	const compiled = compile(policy, schema);
	expect(pairs(compiled)).toEqual(pairs(analysis));
	expect(compiled.ok).toBe(analysis.ok);
	expect(compiled.truncated).toBe(analysis.truncated);
	if (compiled.ok)
		expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(
			canonicalPolicyJson(defineCore(policy)),
		);
	return pairs(analysis);
}

const subjectOf = (attributes?: unknown) =>
	attributes === undefined
		? { type: "user", id: "user-1" }
		: { type: "user", id: "user-1", attributes };
const resourceOf = (attributes: unknown = {}) => ({
	ref: { type: "doc", id: "doc-1" },
	ancestors: [],
	attributes,
});
function factsOf(
	subjectAttributes?: unknown,
	resourceAttributes?: unknown,
	context?: unknown,
): Record<string, unknown> {
	return {
		subject: subjectOf(subjectAttributes),
		resource: resourceOf(resourceAttributes),
		...(context === undefined ? {} : { context }),
	};
}

/**
 * "validateFacts uses LOGICAL fact view pointer /subject/path". Whether a nested path is one
 * pointer segment per path segment or the dotted path as one segment is not fixed by the text, so
 * either form is accepted for nested facts (see the report). Single-segment facts are exact.
 */
function expectLogicalPointer(pointer: string | undefined, root: string, ...segments: string[]) {
	expect([`/${root}/${segments.join("/")}`, `/${root}/${segments.join(".")}`]).toContain(
		pointer ?? "<none>",
	);
}

function getterCounter() {
	return { count: 0 };
}
function withGetter<T extends object>(
	target: T,
	key: string,
	value: unknown,
	counter: { count: number },
): T {
	Object.defineProperty(target, key, {
		enumerable: true,
		configurable: true,
		get() {
			counter.count++;
			return value;
		},
	});
	return target;
}

/** A Proxy whose meta traps throw an error carrying the planted secret. */
function hostile(base: object = {}): object {
	const boom = (): never => {
		throw new Error(SECRET);
	};
	return new Proxy(base, {
		getPrototypeOf: boom,
		ownKeys: boom,
		getOwnPropertyDescriptor: boom,
		get: boom,
		has: boom,
	});
}

const nestObjects = (levels: number): unknown => {
	let value: unknown = 1;
	for (let index = 0; index < levels; index++) value = { a: value };
	return value;
};
const nestArrays = (levels: number): unknown => {
	let value: unknown = [];
	for (let index = 0; index < levels; index++) value = [value];
	return value;
};
const arraysOf = (count: number, length: number): Record<string, unknown> =>
	Object.fromEntries(
		Array.from({ length: count }, (_, index) => [`a${index}`, new Array(length).fill(0)]),
	);

// --------------------------------------------------------------------------------------------
// Schema v1
// --------------------------------------------------------------------------------------------

describe("Schema v1: accepted input and the returned handle", () => {
	const input = () =>
		schemaInput({
			"subject.department": { types: ["string"] },
			"subject.level": { types: ["number", "null"], required: true },
			"resource.tags": { types: [{ array: "string" }] },
			"resource.meta": { types: ["object"] },
			"resource.meta.title": { types: ["string"], required: false },
			"context.payload": { types: ["json"] },
			"context.mixed": {
				types: ["string", "number", "boolean", "null", "object", { array: "json" }],
			},
		});
	const expectedRequired: Record<string, boolean> = {
		"subject.department": false,
		"subject.level": true,
		"resource.tags": false,
		"resource.meta": false,
		"resource.meta.title": false,
		"context.payload": false,
		"context.mixed": false,
	};
	const typeSet = (types: readonly unknown[]) => types.map((type) => JSON.stringify(type)).sort();

	// "public readonly shape exactly normalized schema with required:false made explicit"
	test("the handle is the normalized schema with required made explicit", () => {
		const source = input();
		const handle = define(source);
		expect(sortedOwnKeys(handle)).toEqual(["facts", "format", "id", "version"]);
		expect(handle.format).toBe("rolebook-fact-schema");
		expect(handle.version).toBe(1);
		expect(handle.id).toBe("acceptance");
		expect(Object.keys(handle.facts).sort()).toEqual(Object.keys(expectedRequired).sort());
		for (const [path, isRequired] of Object.entries(expectedRequired)) {
			const declaration = handle.facts[path];
			expect(declaration).toBeDefined();
			if (declaration === undefined) continue;
			expect(sortedOwnKeys(declaration)).toEqual(["required", "types"]);
			expect(declaration.required).toBe(isRequired);
			const sourceTypes = (source.facts as Record<string, { types: unknown[] }>)[path]?.types ?? [];
			expect(typeSet(declaration.types)).toEqual(typeSet(sourceTypes));
		}
	});

	// "no enumerable/nonenumerable brand property on JSON shape"
	test("the handle carries no brand property of any kind", () => {
		const handle = define(input());
		const visit = (value: unknown): void => {
			if (value === null || typeof value !== "object") return;
			for (const key of Reflect.ownKeys(value)) {
				expect(typeof key).toBe("string");
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				expect(descriptor !== undefined && "value" in descriptor).toBe(true);
				if (!(Array.isArray(value) && key === "length")) expect(descriptor?.enumerable).toBe(true);
				visit(descriptor?.value);
			}
		};
		visit(handle);
		expect(sortedOwnKeys(handle)).toEqual(["facts", "format", "id", "version"]);
		expect(JSON.parse(JSON.stringify(handle))).toEqual(handle);
	});

	// "validates, copies and freezes"
	test("the handle is a deeply frozen copy unaffected by later input mutation", () => {
		const source = input();
		const handle = define(source);
		expect(deepFrozen(handle)).toBe(true);
		expect(handle).not.toBe(source as unknown as SchemaHandle);
		const before = JSON.stringify(handle);
		const facts = source.facts as Record<string, { types: unknown[]; required?: boolean }>;
		facts["subject.department"]?.types.push("number");
		facts["subject.extra"] = { types: ["string"] };
		(source as { id: string }).id = "changed";
		expect(JSON.stringify(handle)).toBe(before);
	});

	// "0..256 fact entries"
	test("an empty facts record is accepted", () => {
		const handle = define(schemaInput({}));
		expect(handle.facts).toEqual({});
	});

	// "Schema input cap:256 facts"
	test("256 fact entries are accepted", () => {
		const facts = Object.fromEntries(
			Array.from({ length: 256 }, (_, index) => [`subject.f${index}`, decl("string")]),
		);
		expect(Object.keys(define(schemaInput(facts)).facts)).toHaveLength(256);
	});

	// "Paths containing dots denote nested properties" (segment prefixes, not string prefixes)
	test("a path that is only a string prefix of another is not a prefix declaration", () => {
		const handle = schemaOf({ "subject.ab": decl("string"), "subject.abc": decl("number") });
		expect(Object.keys(handle.facts).sort()).toEqual(["subject.ab", "subject.abc"]);
	});

	// "id is ASCII [A-Za-z][A-Za-z0-9_-]{0,63}"
	test.each(["a", "Z", "a1_-", `a${"b".repeat(63)}`])("id %p is accepted", (id) => {
		expect(define(schemaInput({}, id)).id).toBe(id);
	});

	// "max512 UTF-16 units, safe dot segments, at most16 segments after root"
	test("a path at the 512-unit, 16-segment and 128-unit segment limits is accepted", () => {
		const longPath = `subject.${Array.from({ length: 5 }, () => "x".repeat(100)).join(".")}`;
		expect(longPath).toHaveLength(512);
		const deepPath = `context.${Array.from({ length: 16 }, (_, index) => `s${index}`).join(".")}`;
		const wideSegment = `resource.${"w".repeat(128)}`;
		const handle = schemaOf({
			[longPath]: decl("string"),
			[deepPath]: decl("string"),
			[wideSegment]: decl("string"),
		});
		expect(Object.keys(handle.facts)).toHaveLength(3);
	});

	// "types is a nonempty duplicate-free list of at most6 of ..."; "array:json may coexist"
	test.each([
		[["string"]],
		[["number"]],
		[["boolean"]],
		[["null"]],
		[["object"]],
		[["json"]],
		[[{ array: "string" }]],
		[[{ array: "number" }]],
		[[{ array: "boolean" }]],
		[[{ array: "null" }]],
		[[{ array: "json" }]],
		[[{ array: "json" }, "string"]],
		[["string", "number", "boolean", "null", "object", { array: "json" }]],
	])("types %j are accepted", (types) => {
		const handle = schemaOf({ "context.value": { types } });
		expect(handle.facts["context.value"]?.types).toHaveLength(types.length);
	});

	// "Implicit subject.type,subject.id,resource.type,resource.id ... cannot be redeclared"
	test("context.id and context.type are not reserved identities", () => {
		const handle = schemaOf({ "context.id": decl("number"), "context.type": decl("string") });
		expect(Object.keys(handle.facts).sort()).toEqual(["context.id", "context.type"]);
	});

	// "Prefix declarations of a declared descendant must permit object or json"
	test.each([[["object"]], [["json"]], [["string", "object"]], [["null", "object"]]])(
		"ancestor types %j permit a declared descendant",
		(types) => {
			const handle = schemaOf({ "subject.p": { types }, "subject.p.q": decl("string") });
			expect(Object.keys(handle.facts).sort()).toEqual(["subject.p", "subject.p.q"]);
		},
	);

	// "A descendant implies no required ancestor"
	test("a descendant may be declared without declaring its ancestors", () => {
		const handle = schemaOf({ "resource.a.b.c": required("string") });
		expect(Object.keys(handle.facts)).toEqual(["resource.a.b.c"]);
	});
});

describe("Schema v1: header, snapshot and root-shape faults", () => {
	// "DefineFactSchema malformed format/version yields INVALID_SCHEMA, no future-version interpretation"
	test.each([
		["missing format", { version: 1, id: "a", facts: {} }],
		["wrong format", { format: "Rolebook-fact-schema", version: 1, id: "a", facts: {} }],
		["padded format", { format: "rolebook-fact-schema ", version: 1, id: "a", facts: {} }],
		["numeric format", { format: 1, version: 1, id: "a", facts: {} }],
		["missing version", { format: "rolebook-fact-schema", id: "a", facts: {} }],
		["future version", { format: "rolebook-fact-schema", version: 2, id: "a", facts: {} }],
		["version 0", { format: "rolebook-fact-schema", version: 0, id: "a", facts: {} }],
		["string version", { format: "rolebook-fact-schema", version: "1", id: "a", facts: {} }],
		["fractional version", { format: "rolebook-fact-schema", version: 1.5, id: "a", facts: {} }],
		["null version", { format: "rolebook-fact-schema", version: null, id: "a", facts: {} }],
	])("%s is one INVALID_SCHEMA at the empty pointer", (_name, input) => {
		rootFault(input);
	});

	// "id is ASCII [A-Za-z][A-Za-z0-9_-]{0,63}"
	test.each(["", "1a", "_a", "-a", "a b", "a.b", "a/b", "é", `a${"b".repeat(64)}`, 5, null])(
		"id %p is one INVALID_SCHEMA at the empty pointer",
		(id) => {
			rootFault(schemaInput({}, id as string));
		},
	);

	test("a missing id is one INVALID_SCHEMA at the empty pointer", () => {
		rootFault({ format: "rolebook-fact-schema", version: 1, facts: {} });
	});

	// "Exact JSON-compatible declarative input {format,version,id,facts}"; "unknown fields"
	test.each([
		["null", null],
		["undefined", undefined],
		["a string", "rolebook-fact-schema"],
		["a number", 1],
		["an array", []],
		["a Map", new Map([["format", "rolebook-fact-schema"]])],
		["an unknown top-level field", { ...schemaInput({}), description: "x" }],
		["missing facts", { format: "rolebook-fact-schema", version: 1, id: "a" }],
		["array facts", { ...schemaInput({}), facts: [] }],
		["null facts", { ...schemaInput({}), facts: null }],
		["string facts", { ...schemaInput({}), facts: "subject.a" }],
	])("%s is one INVALID_SCHEMA at the empty pointer", (_name, input) => {
		rootFault(input);
	});

	// "accessors/symbol keys/non-plain records, cyclic values and undefined"
	test("a class instance as the schema is rejected", () => {
		class Schema {
			format = "rolebook-fact-schema";
			version = 1;
			id = "a";
			facts = {};
		}
		rootFault(new Schema());
	});

	test("a class instance as a declaration is rejected", () => {
		class Declaration {
			types = ["string"];
		}
		rootFault(schemaInput({ "subject.a": new Declaration() }));
	});

	test("a Map as the facts record is rejected", () => {
		rootFault({ ...schemaInput({}), facts: new Map([["subject.a", decl("string")]]) });
	});

	test("a Date as the id is rejected", () => {
		rootFault(schemaInput({}, new Date(0) as unknown as string));
	});

	// "no getters executed"
	test("an accessor on the schema root is rejected without being invoked", () => {
		const counter = getterCounter();
		const input = withGetter(
			{ format: "rolebook-fact-schema", version: 1, facts: {} },
			"id",
			"a",
			counter,
		);
		rootFault(input);
		expect(counter.count).toBe(0);
	});

	test("an accessor inside a declaration is rejected without being invoked", () => {
		const counter = getterCounter();
		rootFault(schemaInput({ "subject.a": withGetter(decl("string"), "required", true, counter) }));
		expect(counter.count).toBe(0);
	});

	test("an accessor on a types array element is rejected without being invoked", () => {
		const counter = getterCounter();
		const types: unknown[] = ["string"];
		withGetter(types, "0", "string", counter);
		rootFault(schemaInput({ "subject.a": { types } }));
		expect(counter.count).toBe(0);
	});

	test("a symbol key in a declaration is rejected", () => {
		rootFault(schemaInput({ "subject.a": { types: ["string"], [Symbol("brand")]: true } }));
	});

	test("a symbol key on the schema root is rejected", () => {
		rootFault({ ...schemaInput({}), [Symbol("brand")]: true });
	});

	test("a cyclic value is rejected", () => {
		const declaration: Record<string, unknown> = { types: ["string"] };
		declaration.self = declaration;
		rootFault(schemaInput({ "subject.a": declaration }));
	});

	test.each([
		["required: undefined", { "subject.a": { types: ["string"], required: undefined } }],
		["an undefined declaration", { "subject.a": undefined }],
		["an undefined type", { "subject.a": { types: ["string", undefined] } }],
	])("%s is rejected as one INVALID_SCHEMA at the empty pointer", (_name, facts) => {
		rootFault(schemaInput(facts));
	});

	test("a function value is rejected", () => {
		rootFault(schemaInput({ "subject.a": { types: ["string"], required: () => true } }));
	});

	test("a sparse types array is rejected", () => {
		const types = new Array(2);
		types[1] = "string";
		rootFault(schemaInput({ "subject.a": { types } }));
	});

	// "Proxy meta traps may execute and must be caught"
	test("a Proxy whose traps throw is one INVALID_SCHEMA and the trap error does not escape", () => {
		rootFault(hostile());
		rootFault(schemaInput({ "subject.a": hostile() }));
	});
});

describe("Schema v1: bounds", () => {
	// "Schema input cap:256 facts"; "objects up to256 keys for facts only"
	test("257 fact entries are one INVALID_SCHEMA at the empty pointer", () => {
		const facts = Object.fromEntries(
			Array.from({ length: 257 }, (_, index) => [`subject.f${index}`, decl("string")]),
		);
		rootFault(schemaInput(facts));
	});

	// "otherwise64"
	test("a declaration with 65 keys is one INVALID_SCHEMA at the empty pointer", () => {
		const declaration: Record<string, unknown> = { types: ["string"] };
		for (let index = 0; index < 64; index++) declaration[`k${index}`] = 0;
		rootFault(schemaInput({ "subject.a": declaration }));
	});

	test("a schema root with 65 keys is one INVALID_SCHEMA at the empty pointer", () => {
		const input: Record<string, unknown> = schemaInput({});
		for (let index = 0; index < 61; index++) input[`k${index}`] = 0;
		expect(Object.keys(input)).toHaveLength(65);
		rootFault(input);
	});

	// "arrays max128" (bounded before the at-most-6 declaration rule is applied)
	test("a 129-element types array is one INVALID_SCHEMA at the empty pointer", () => {
		rootFault(schemaInput({ "subject.a": { types: new Array(129).fill("string") } }));
	});

	// "strings max512 except serialized output cap"
	test("a 513-unit string value is one INVALID_SCHEMA at the empty pointer", () => {
		rootFault(schemaInput({ "subject.a": { types: ["string"], note: "x".repeat(513) } }));
	});

	// "32 container depth"
	test("container depth over 32 is one INVALID_SCHEMA at the empty pointer", () => {
		rootFault(schemaInput({ "subject.a": { types: ["string"], extra: nestArrays(40) } }));
	});

	// "4096 total nodes"
	test("more than 4096 nodes is one INVALID_SCHEMA at the empty pointer", () => {
		const facts = Object.fromEntries(
			Array.from({ length: 64 }, (_, index) => [
				`subject.f${index}`,
				{ types: ["string"], extra: new Array(100).fill(0) },
			]),
		);
		rootFault(schemaInput(facts));
	});

	// "64KiB UTF-8 canonical serialized size"
	test("a schema of valid declarations over 64KiB is one INVALID_SCHEMA at the empty pointer", () => {
		const path = (index: number) =>
			`subject.f${String(index).padStart(3, "0")}.${"x".repeat(127)}.${"y".repeat(127)}.${"z".repeat(30)}`;
		const facts = Object.fromEntries(
			Array.from({ length: 256 }, (_, index) => [path(index), decl("string")]),
		);
		expect(JSON.stringify(schemaInput(facts)).length).toBeGreaterThan(80_000);
		rootFault(schemaInput(facts));
		const smaller = Object.fromEntries(
			Array.from({ length: 150 }, (_, index) => [path(index), decl("string")]),
		);
		expect(JSON.stringify(schemaInput(smaller)).length).toBeLessThan(55_000);
		expect(Object.keys(define(schemaInput(smaller)).facts)).toHaveLength(150);
	});

	// "max512 UTF-16 units" (whether this is a budget or a path fault is not fixed: code only)
	test("a 513-unit fact path is rejected", () => {
		const path = `subject.${Array.from({ length: 5 }, () => "x".repeat(100)).join(".")}y`;
		expect(path).toHaveLength(513);
		rejectSchema(schemaInput({ [path]: decl("string") }));
	});

	// "max128 record cap, count omitted errors"; "truncated true only if further ... omitted"
	test("more than 128 declaration errors are capped at 128 with truncated true", () => {
		const facts = Object.fromEntries(
			Array.from({ length: 200 }, (_, index) => [
				`subject.f${String(index).padStart(3, "0")}`,
				decl("bogus"),
			]),
		);
		const failure = rejectSchema(schemaInput(facts));
		expect(failure.diagnostics).toHaveLength(MAX_DIAGNOSTICS);
		expect(failure.truncated).toBe(true);
		expect(failure.diagnostics[0]?.pointer).toBe("/facts/subject.f000");
	});

	test("a single declaration error is not truncated", () => {
		expect(rejectSchema(schemaInput({ "subject.a": decl("bogus") })).truncated).toBe(false);
	});
});

describe("Schema v1: fact path declarations", () => {
	// "root paths subject/resource/context follow current Core factPath grammar"; "Reject other
	// roots, unsafe names, numeric/array traversal, wildcard paths"
	test.each([
		["user.name", "/facts/user.name"],
		["Subject.name", "/facts/Subject.name"],
		["subject", "/facts/subject"],
		["context", "/facts/context"],
		["subject.", "/facts/subject."],
		["subject..a", "/facts/subject..a"],
		["subject.a.", "/facts/subject.a."],
		[".subject.a", "/facts/.subject.a"],
		["subject.__proto__", "/facts/subject.__proto__"],
		["subject.constructor", "/facts/subject.constructor"],
		["resource.a.prototype", "/facts/resource.a.prototype"],
		["subject.0", "/facts/subject.0"],
		["subject.tags.0", "/facts/subject.tags.0"],
		["subject.1abc", "/facts/subject.1abc"],
		["subject.tags[0]", "/facts/subject.tags[0]"],
		["subject.*", "/facts/subject.*"],
		["subject.**", "/facts/subject.**"],
		["context.a.*", "/facts/context.a.*"],
		["subject.a b", "/facts/subject.a b"],
		["subject.é", "/facts/subject.é"],
		[`subject.${"w".repeat(129)}`, `/facts/subject.${"w".repeat(129)}`],
		[
			`subject.${Array.from({ length: 17 }, (_, index) => `s${index}`).join(".")}`,
			`/facts/subject.${Array.from({ length: 17 }, (_, index) => `s${index}`).join(".")}`,
		],
		["", "/facts/"],
	])("path %p is rejected at %p", (path, pointer) => {
		declarationFault({ [path]: decl("string") }, pointer);
	});

	// "RFC6901 escape property segments (~ -> ~0,/ -> ~1)"; "Schema paths /facts/escapedWholeFactPath"
	test.each([
		["subject.a/b", "/facts/subject.a~1b"],
		["subject.a~b", "/facts/subject.a~0b"],
		["subject.x~1", "/facts/subject.x~01"],
		["subject.~/", "/facts/subject.~0~1"],
		["a/b", "/facts/a~1b"],
	])("path %p is reported at the escaped pointer %p", (path, pointer) => {
		declarationFault({ [path]: decl("string") }, pointer);
	});

	// "Implicit subject.type,subject.id,resource.type,resource.id ... cannot be redeclared"
	test.each(["subject.type", "subject.id", "resource.type", "resource.id"])(
		"redeclaring implicit identity %p is rejected",
		(path) => {
			declarationFault({ [path]: decl("string") }, `/facts/${path}`);
			declarationFault({ [path]: required("string") }, `/facts/${path}`);
		},
	);

	// "implicit identity declarations participate in prefix conflict checks (subject.id.child is invalid)"
	test.each(["subject.id.child", "subject.type.child", "resource.id.child", "resource.type.a.b"])(
		"a descendant %p of an implicit identity is rejected",
		(path) => {
			declarationFault({ [path]: decl("string") }, `/facts/${path}`);
		},
	);

	// "Prefix declarations of a declared descendant must permit object or json"; "Prefix conflicts
	// attributed to descendant path"; "traversing arrays never works even when array elements are objects"
	test.each([
		[["string"]],
		[["number"]],
		[["boolean"]],
		[["null"]],
		[["string", "null"]],
		[[{ array: "json" }]],
		[[{ array: "string" }, "null"]],
	])("ancestor types %j conflict with a declared descendant", (types) => {
		declarationFault(
			{ "subject.p": { types }, "subject.p.q": decl("string") },
			"/facts/subject.p.q",
		);
	});

	test("a conflict with a non-adjacent ancestor is attributed to the descendant", () => {
		declarationFault(
			{ "subject.p": decl("string"), "subject.p.q.r": decl("string") },
			"/facts/subject.p.q.r",
		);
	});

	// "Per declaration malformed type prevents prefix reasoning from that declaration, but
	// descendants still validate against other well-formed prefixes/implicitidentities."
	test("a malformed ancestor declaration does not produce a prefix conflict", () => {
		declarationFault(
			{ "subject.p": decl("bogus"), "subject.p.q": decl("string") },
			"/facts/subject.p",
		);
	});

	test("a descendant still conflicts with another well-formed ancestor", () => {
		const failure = rejectSchema(
			schemaInput({
				"subject.p": decl("bogus"),
				"subject.p.q": decl("string"),
				"subject.p.q.r": decl("string"),
			}),
		);
		expect(distinctPointers(failure)).toEqual(["/facts/subject.p", "/facts/subject.p.q.r"]);
	});
});

describe("Schema v1: declaration shape and type lists", () => {
	// "FactDeclaration = {types: readonly FactType[], required?:boolean}"; "There are no
	// enums/pattern/default/transform/ref/computed fields"
	test.each([
		["a string declaration", "string"],
		["a null declaration", null],
		["an array declaration", ["string"]],
		["a number declaration", 1],
		["missing types", {}],
		["string types", { types: "string" }],
		["object types", { types: { 0: "string" } }],
		["empty types", { types: [] }],
		["string required", { types: ["string"], required: "yes" }],
		["null required", { types: ["string"], required: null }],
		["numeric required", { types: ["string"], required: 1 }],
		["a default field", { types: ["string"], default: "x" }],
		["an enum field", { types: ["string"], enum: ["a"] }],
		["a pattern field", { types: ["string"], pattern: "^a" }],
		["a transform field", { types: ["string"], transform: "trim" }],
		["a ref field", { types: ["string"], ref: "subject.a" }],
		["a computed field", { types: ["string"], computed: true }],
		["a description field", { types: ["string"], description: "x" }],
	])("%s is rejected at the declaration pointer", (_name, declaration) => {
		declarationFault({ "subject.a": declaration }, "/facts/subject.a");
	});

	// "nonempty duplicate-free list of at most6"; "Exactly one array descriptor allowed. json must
	// appear alone"; "Exact duplicate types include identical array descriptor"; "Top-level "json" alone"
	test.each([
		[["string", "string"]],
		[["json", "json"]],
		[[{ array: "string" }, { array: "string" }]],
		[[{ array: "string" }, { array: "number" }]],
		[["json", "string"]],
		[["string", "json"]],
		[["json", { array: "string" }]],
		[["json", { array: "json" }]],
		[["string", "number", "boolean", "null", "object", { array: "json" }, { array: "string" }]],
		[["int"]],
		[["date"]],
		[["Integer"]],
		[["integer", "number"]],
		[["number", "integer"]],
		[["iso-date", "string"]],
		[["string", "iso-date"]],
		[[{ array: "integer" }, { array: "number" }]],
		[["array"]],
		[["undefined"]],
		[["any"]],
		[["String"]],
		[[{ array: "object" }]],
		[[{ array: "array" }]],
		[[{ array: { array: "string" } }]],
		[[{ array: "json", extra: 1 }]],
		[[{}]],
		[[{ items: "string" }]],
		[[5]],
		[[null]],
		[[["string"]]],
	])("types %j are rejected at the declaration pointer", (types) => {
		declarationFault({ "subject.a": { types } }, "/facts/subject.a");
	});
});

describe("Schema v1: diagnostic order", () => {
	// "sorted schema paths and role names using JS UTF-16 code-unit order"
	test("declaration errors follow UTF-16 code-unit order of the whole path", () => {
		const failure = rejectSchema(
			schemaInput({
				"subject.b": decl("bogus"),
				"context.z": decl("bogus"),
				"subject.B": decl("bogus"),
				"resource.m": decl("bogus"),
				"subject.a_b": decl("bogus"),
				"subject.a-b": decl("bogus"),
				"subject.aB": decl("bogus"),
			}),
		);
		expect(distinctPointers(failure)).toEqual([
			"/facts/context.z",
			"/facts/resource.m",
			"/facts/subject.B",
			"/facts/subject.a-b",
			"/facts/subject.aB",
			"/facts/subject.a_b",
			"/facts/subject.b",
		]);
	});

	// "Prefix conflicts attributed to descendant path in sorted order"
	test("path, identity, shape and prefix errors interleave in sorted path order", () => {
		const failure = rejectSchema(
			schemaInput({
				"subject.z": decl("bogus"),
				"subject.id": decl("string"),
				"subject.p.q": decl("string"),
				"subject.p": decl("number"),
				"other.root": decl("string"),
				"context.a": { types: ["string"], default: "x" },
			}),
		);
		expect(distinctPointers(failure)).toEqual([
			"/facts/context.a",
			"/facts/other.root",
			"/facts/subject.id",
			"/facts/subject.p.q",
			"/facts/subject.z",
		]);
	});

	// "Deterministic order"
	test("insertion order of the facts record does not change the diagnostics", () => {
		const entries: [string, unknown][] = [
			["subject.b", decl("bogus")],
			["subject.a", decl("string", "string")],
			["context.c", { types: ["string"], x: 1 }],
		];
		const forward = rejectSchema(schemaInput(Object.fromEntries(entries)));
		const backward = rejectSchema(schemaInput(Object.fromEntries([...entries].reverse())));
		expect(pairs(backward)).toEqual(pairs(forward));
		expect(backward.truncated).toBe(forward.truncated);
	});
});

describe("Schema v1: FactSchemaError", () => {
	// "defineFactSchema throws FactSchemaError with readonly code and frozen diagnostics/truncated
	// fields"; "Error class message fixed"
	test("errors from different faults share one fixed message", () => {
		const first = rejectSchema(null);
		const second = rejectSchema(schemaInput({ "subject.a": decl("bogus") }));
		const third = rejectSchema(schemaInput({}, "1bad"));
		expect(second.message).toBe(first.message);
		expect(third.message).toBe(first.message);
		for (const failure of [first, second, third]) {
			expect(deepFrozen(failure.diagnostics)).toBe(true);
			expect(failure.code).toBe("INVALID_SCHEMA");
		}
	});

	test("identical input produces identical errors", () => {
		const input = () =>
			schemaInput({ "subject.b": decl("bogus"), "subject.a": decl("string"), "x.y": decl("x") });
		const first = rejectSchema(input());
		const second = rejectSchema(input());
		expect(JSON.stringify(second.diagnostics)).toBe(JSON.stringify(first.diagnostics));
		expect(second.truncated).toBe(first.truncated);
		expect(second.message).toBe(first.message);
	});
});

// --------------------------------------------------------------------------------------------
// Forged handles
// --------------------------------------------------------------------------------------------

describe("Public API: only genuine module-produced schema handles", () => {
	const genuine = () =>
		schemaOf({ "subject.department": decl("string"), "resource.meta": decl("object") });
	const plainCopy = () => ({
		format: "rolebook-fact-schema",
		version: 1,
		id: "acceptance",
		facts: {
			"subject.department": { types: ["string"], required: false },
			"resource.meta": { types: ["object"], required: false },
		},
	});
	const forgeries: [string, () => unknown][] = [
		["a structurally identical plain object", plainCopy],
		["a frozen structurally identical object", () => deepFreeze(plainCopy())],
		["a JSON round-trip of a real handle", () => JSON.parse(JSON.stringify(genuine()))],
		["a Proxy around a real handle", () => new Proxy(genuine(), {})],
		["an object inheriting from a real handle", () => Object.create(genuine())],
		["the raw schema input", () => schemaInput({ "subject.department": decl("string") })],
		["null", () => null],
		["undefined", () => undefined],
		["a string", () => "rolebook-fact-schema"],
		["a throwing Proxy", () => hostile()],
	];
	const validPolicy = () => whereOf({ fact: "subject.ghost", operator: "exists" });

	const expectInvalidSchema = (outcome: Outcome) => {
		expect(outcome.ok).toBe(false);
		expect(outcome.diagnostics).toHaveLength(1);
		expect(outcome.diagnostics[0]?.code).toBe("INVALID_SCHEMA");
		expect(outcome.diagnostics[0]?.severity).toBe("error");
		expect(outcome.truncated).toBe(false);
	};

	// "Unknown/forged schema handle yields one INVALID_SCHEMA diagnostic and ok:false for
	// analyzePolicy/compilePolicy/validateFacts"; "(does not throw)"
	test.each(forgeries)("analyzePolicy with %s returns one INVALID_SCHEMA", (_name, forge) => {
		expectInvalidSchema(analyze(validPolicy(), forge()));
	});

	test.each(forgeries)("compilePolicy with %s returns one INVALID_SCHEMA", (_name, forge) => {
		const outcome = compile(validPolicy(), forge());
		expectInvalidSchema(outcome);
		expect("policy" in outcome).toBe(false);
	});

	test.each(forgeries)("validateFacts with %s returns one INVALID_SCHEMA", (_name, forge) => {
		expectInvalidSchema(validate(forge(), factsOf({ department: "x" })));
	});

	test("the genuine handle is accepted by all three operations", () => {
		const schema = genuine();
		expect(analyze(whereOf({ fact: "subject.department", operator: "exists" }), schema).ok).toBe(
			true,
		);
		expect(compile(whereOf({ fact: "subject.department", operator: "exists" }), schema).ok).toBe(
			true,
		);
		expect(validate(schema, factsOf({ department: "x" })).ok).toBe(true);
	});
});

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object") {
		for (const key of Reflect.ownKeys(value))
			deepFreeze((value as Record<PropertyKey, unknown>)[key]);
		Object.freeze(value);
	}
	return value;
}

// --------------------------------------------------------------------------------------------
// Static analysis rules
// --------------------------------------------------------------------------------------------

describe("Static analysis rules: INVALID_POLICY", () => {
	const schema = () => schemaOf({ "subject.left": decl("number") });

	// "catch invalid policy as INVALID_POLICY without returning raw error text"; "Invalid root uses
	// empty pointer"
	test.each([
		["null", null],
		["a string", "policy"],
		["a number", 42],
		["an array", []],
	])("a policy that is %s is one INVALID_POLICY at the empty pointer", (_name, policy) => {
		expect(policyPairs(policy, schema())).toEqual([["INVALID_POLICY", ""]]);
	});

	const invalid: [string, () => unknown][] = [
		["empty roles", () => policyOf({})],
		[
			"an undeclared permission",
			() => policyOf({ r: role([rule(undefined, { permission: "x:y" })]) }),
		],
		[
			"a malformed literal for a declared fact",
			() => whereOf({ fact: "subject.left", operator: "startsWith", value: "" }),
		],
		[
			"an ordering literal that is not a number or string",
			() => whereOf({ fact: "subject.left", operator: "lessThan", value: true }),
		],
		[
			"a malformed condition next to unknown facts",
			() =>
				whereOf({
					all: [ghost(), { fact: "subject.left", operator: "sizeEquals", value: -1 }],
				}),
		],
		["an unknown top-level key", () => ({ ...policyOf({ r: role([rule()]) }), extra: 1 })],
	];

	test.each(invalid)("%s is exactly one INVALID_POLICY without raw error text", (_name, make) => {
		let coreMessage = "";
		try {
			defineCore(make());
		} catch (error) {
			coreMessage = (error as Error).message;
		}
		expect(coreMessage).not.toBe("");
		for (const outcome of [analyze(make(), schema()), compile(make(), schema())]) {
			expect(outcome.ok).toBe(false);
			expect(outcome.truncated).toBe(false);
			expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["INVALID_POLICY"]);
			expect(outcome.diagnostics[0]?.message).not.toBe(coreMessage);
			expect(outcome.diagnostics[0]?.message).not.toContain("Invalid Rolebook policy");
		}
	});

	// "Proxy metadata traps can run but exceptions are caught under stated INVALID_* outcomes"
	test("a policy whose Proxy traps throw is one INVALID_POLICY and does not throw", () => {
		for (const outcome of [analyze(hostile(), schema()), compile(hostile(), schema())]) {
			expect(outcome.ok).toBe(false);
			expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["INVALID_POLICY"]);
		}
	});

	test("a policy with an accessor is one INVALID_POLICY and the getter is not invoked", () => {
		const counter = getterCounter();
		const policy = withGetter(
			{ resources: RESOURCES } as Record<string, unknown>,
			"roles",
			{ r: role([rule()]) },
			counter,
		);
		for (const outcome of [analyze(policy, schema()), compile(policy, schema())]) {
			expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["INVALID_POLICY"]);
		}
		expect(counter.count).toBe(0);
	});
});

describe("Static analysis rules: UNKNOWN_FACT", () => {
	const schema = () =>
		schemaOf({
			"subject.left": decl("number"),
			"subject.right": decl("number"),
			"subject.profile": decl("object"),
			"subject.blob": decl("json"),
			"subject.profile.name": decl("string"),
			"context.opt": { types: ["string"], required: false },
		});

	// "Unknown left/dynamic-operand fact path is UNKNOWN_FACT error"; "unknown leaf fact at /fact,
	// unknown operand at /value/fact"
	test("an unknown left fact is reported at /fact", () => {
		expect(
			policyPairs(whereOf({ fact: "subject.ghost", operator: "equals", value: 1 }), schema()),
		).toEqual([["UNKNOWN_FACT", `${W}/fact`]]);
	});

	test("an unknown dynamic operand is reported at /value/fact", () => {
		expect(
			policyPairs(
				whereOf({ fact: "subject.left", operator: "equals", value: { fact: "resource.ghost" } }),
				schema(),
			),
		).toEqual([["UNKNOWN_FACT", `${W}/value/fact`]]);
	});

	// "each leaf left fact then operand fact then compatibility"
	test("both unknown facts are reported left then right", () => {
		expect(
			policyPairs(
				whereOf({
					fact: "context.ghost",
					operator: "lessThan",
					value: { fact: "subject.phantom" },
				}),
				schema(),
			),
		).toEqual([
			["UNKNOWN_FACT", `${W}/fact`],
			["UNKNOWN_FACT", `${W}/value/fact`],
		]);
	});

	// "If left or operand fact unknown, report each in left/right order then suppress compatibility
	// diagnostics for that leaf"
	test("an unknown operand suppresses an otherwise impossible compatibility error", () => {
		expect(
			policyPairs(
				whereOf({ fact: "subject.left", operator: "startsWith", value: { fact: "subject.ghost" } }),
				schema(),
			),
		).toEqual([["UNKNOWN_FACT", `${W}/value/fact`]]);
	});

	test("an unknown left fact suppresses an otherwise impossible compatibility error", () => {
		expect(
			policyPairs(
				whereOf({
					fact: "subject.ghost",
					operator: "startsWith",
					value: { fact: "subject.right" },
				}),
				schema(),
			),
		).toEqual([["UNKNOWN_FACT", `${W}/fact`]]);
	});

	// "All logical nodes are visited statically regardless of runtime short circuits"
	test.each([
		[
			"any after a satisfied child",
			{ any: [{ fact: "subject.id", operator: "exists" }, ghost()] },
			`${W}/any/1/fact`,
		],
		[
			"all after a false child",
			{ all: [{ fact: "subject.id", operator: "exists", value: false }, ghost()] },
			`${W}/all/1/fact`,
		],
		["none", { none: [ghost()] }, `${W}/none/0/fact`],
		["not", { not: ghost() }, `${W}/not/fact`],
		[
			"a nested branch",
			{ any: [{ fact: "subject.id", operator: "exists" }, { all: [{ not: ghost() }] }] },
			`${W}/any/1/all/0/not/fact`,
		],
	])("an unknown fact in %s is reported", (_name, where, pointer) => {
		expect(policyPairs(whereOf(where), schema())).toEqual([["UNKNOWN_FACT", pointer]]);
	});

	// "implicit identities known"
	test("implicit identities are known facts", () => {
		const where = {
			all: [
				{ fact: "subject.type", operator: "equals", value: "user" },
				{ fact: "subject.id", operator: "equals", value: { fact: "resource.id" } },
				{ fact: "resource.type", operator: "exists" },
			],
		};
		expect(policyPairs(whereOf(where), schemaOf({}))).toEqual([]);
	});

	// "A declared descendant is not inferred from an object/json declaration: paths must be declared exactly"
	test.each([
		["an object parent", "subject.profile.age"],
		["a json parent", "subject.blob.inner"],
		["an implicit identity", "subject.id.child"],
		["a different root", "resource.left"],
		["a declared fact's parent", "subject.profile.name.first"],
	])("a child of %s is unknown unless declared exactly", (_name, fact) => {
		expect(policyPairs(whereOf({ fact, operator: "exists" }), schema())).toEqual([
			["UNKNOWN_FACT", `${W}/fact`],
		]);
	});

	test("an exactly declared nested path and an optional fact are known", () => {
		const where = {
			all: [
				{ fact: "subject.profile.name", operator: "exists" },
				{ fact: "context.opt", operator: "equals", value: "x" },
			],
		};
		expect(policyPairs(whereOf(where), schema())).toEqual([]);
	});

	// "analyze each direct rule.where exactly once including field-restricted rules"
	test("a field-restricted rule's where is analysed once", () => {
		const policy = policyOf({ r: role([rule(ghost(), { fields: ["title", "meta.*"] })]) });
		expect(policyPairs(policy, schema())).toEqual([["UNKNOWN_FACT", `${W}/fact`]]);
	});

	// "Traverse declared defining roles/rules/where nodes, never expand inherited rules again"
	test("inherited rules are not analysed again in the inheriting role", () => {
		const policy = policyOf({
			parent: role([rule(ghost())]),
			child: role([], ["parent"]),
			grandchild: role([rule(undefined, { permission: "doc:update" })], ["child"]),
		});
		expect(policyPairs(policy, schema())).toEqual([
			["UNKNOWN_FACT", "/roles/parent/rules/0/where/fact"],
		]);
	});

	// "Policy pointers use actual roles/rules/index/where/logical property/index location"
	test("role names containing dots appear unescaped in the pointer", () => {
		const policy = policyOf({
			"team.lead": role([rule(), rule(ghost(), { permission: "doc:update" })]),
		});
		expect(policyPairs(policy, schema())).toEqual([
			["UNKNOWN_FACT", "/roles/team.lead/rules/1/where/fact"],
		]);
	});
});

// --------------------------------------------------------------------------------------------
// Operand compatibility
// --------------------------------------------------------------------------------------------

type Right = { readonly literal: unknown } | { readonly fact: readonly unknown[] };
interface CompatibilityRow {
	readonly operator: string;
	readonly left: readonly unknown[];
	readonly right?: Right;
	readonly exists?: boolean;
	readonly expected: "none" | "error" | "warning";
}
const lit = (literal: unknown): Right => ({ literal });
const dyn = (...types: unknown[]): Right => ({ fact: types });
const row = (
	operator: string,
	left: readonly unknown[],
	right: Right | undefined,
	expected: CompatibilityRow["expected"],
): CompatibilityRow =>
	right === undefined ? { operator, left, expected } : { operator, left, right, expected };

const ARRAY = (element: string) => ({ array: element });

// "exists accepts any declared type; its literal boolean follows Core."
const existsRows: CompatibilityRow[] = [
	row("exists", ["string"], undefined, "none"),
	row("exists", ["null"], undefined, "none"),
	row("exists", ["object"], undefined, "none"),
	row("exists", ["json"], undefined, "none"),
	row("exists", [ARRAY("json")], undefined, "none"),
	{ operator: "exists", left: ["number"], exists: false, expected: "none" },
	{ operator: "exists", left: ["boolean", "null"], exists: true, expected: "none" },
];

// "equals/notEquals accept every bounded JSON pair (different types yield a known boolean, not an error)"
const equalityRows: CompatibilityRow[] = ["equals", "notEquals"].flatMap((operator) => [
	row(operator, ["number"], lit("text"), "none"),
	row(operator, ["string"], lit({ a: [1, null] }), "none"),
	row(operator, [ARRAY("number")], lit(true), "none"),
	row(operator, ["boolean"], dyn("object"), "none"),
	row(operator, ["json"], dyn(ARRAY("null")), "none"),
	row(operator, ["null", "string"], dyn("number", ARRAY("string")), "none"),
]);

// "oneOf/noneOf require a nonempty array on the right; elements can be any JSON and different
// left types are legal"
const membershipRows: CompatibilityRow[] = ["oneOf", "noneOf"].flatMap((operator) => [
	row(operator, ["object"], lit(["a", 1]), "none"),
	row(operator, ["number"], lit([{ x: 1 }, null]), "none"),
	row(operator, ["json"], lit(["a"]), "none"),
	row(operator, ["string"], dyn("string"), "error"),
	row(operator, ["string"], dyn("number", "boolean", "null", "object"), "error"),
	row(operator, ["string"], dyn("string", ARRAY("string")), "warning"),
	row(operator, ["string"], dyn(ARRAY("string")), "warning"),
	row(operator, ["number"], dyn("json"), "warning"),
]);

// "contains accepts array left with any JSON right OR string left with nonempty string right"
const containsRows: CompatibilityRow[] = [
	row("contains", [ARRAY("string")], lit("x"), "none"),
	row("contains", [ARRAY("number")], lit({ k: 1 }), "none"),
	row("contains", [ARRAY("json")], dyn("object"), "none"),
	row("contains", ["string"], lit("x"), "none"),
	row("contains", [ARRAY("string"), "string"], lit("x"), "none"),
	row("contains", ["number"], lit("x"), "error"),
	row("contains", ["string"], lit(5), "error"),
	row("contains", ["object", "null", "boolean"], dyn("string"), "error"),
	row("contains", ["string"], dyn("number", ARRAY("string")), "error"),
	row("contains", ["string", "number"], lit("x"), "warning"),
	row("contains", ["string"], dyn("string"), "warning"),
	row("contains", ["string", ARRAY("string")], lit(5), "warning"),
	row("contains", ["json"], lit("x"), "warning"),
];

// "containsAll requires array left and nonempty array right."
const containsAllRows: CompatibilityRow[] = [
	row("containsAll", [ARRAY("string")], lit(["a"]), "none"),
	row("containsAll", [ARRAY("json")], lit([{ a: 1 }]), "none"),
	row("containsAll", ["string"], lit(["a"]), "error"),
	row("containsAll", ["object", "null"], lit(["a"]), "error"),
	row("containsAll", [ARRAY("string")], dyn("string", "object"), "error"),
	row("containsAll", ["string", ARRAY("string")], lit(["a"]), "warning"),
	row("containsAll", [ARRAY("string")], dyn(ARRAY("string")), "warning"),
	row("containsAll", ["json"], lit(["a"]), "warning"),
];

// "sizeEquals requires string/array left and nonnegative integer right."
const sizeRows: CompatibilityRow[] = [
	row("sizeEquals", ["string"], lit(3), "none"),
	row("sizeEquals", [ARRAY("boolean"), "string"], lit(0), "none"),
	row("sizeEquals", ["number"], lit(3), "error"),
	row("sizeEquals", ["object"], lit(1), "error"),
	row("sizeEquals", ["string"], dyn("string"), "error"),
	row("sizeEquals", ["string", "object"], lit(3), "warning"),
	row("sizeEquals", ["string"], dyn("number"), "warning"),
	row("sizeEquals", [ARRAY("string")], dyn("number", "string"), "warning"),
	row("sizeEquals", ["json"], lit(2), "warning"),
];

// "startsWith/endsWith require string left and nonempty string right."
const affixRows: CompatibilityRow[] = ["startsWith", "endsWith"].flatMap((operator) => [
	row(operator, ["string"], lit("a"), "none"),
	row(operator, ["number"], lit("a"), "error"),
	row(operator, [ARRAY("string")], lit("a"), "error"),
	row(operator, ["string"], dyn("number"), "error"),
	row(operator, ["string", "null"], lit("a"), "warning"),
	row(operator, ["string"], dyn("string"), "warning"),
	row(operator, ["json"], lit("a"), "warning"),
]);

// "Four ordered operators require two numbers or two strings."
const orderedRows: CompatibilityRow[] = [
	"lessThan",
	"lessThanOrEqual",
	"greaterThan",
	"greaterThanOrEqual",
].flatMap((operator) => [
	row(operator, ["number"], lit(5), "none"),
	row(operator, ["string"], lit("m"), "none"),
	row(operator, ["number"], dyn("number"), "none"),
	row(operator, ["string"], dyn("string"), "none"),
	row(operator, ["number"], lit("m"), "error"),
	row(operator, ["boolean", "null"], lit(5), "error"),
	row(operator, [ARRAY("number")], lit(5), "error"),
	row(operator, ["number"], dyn("string"), "error"),
	row(operator, ["number", "string"], lit(5), "warning"),
	row(operator, ["number"], dyn("number", "string"), "warning"),
	row(operator, ["number", "string"], dyn("number", "string"), "warning"),
	row(operator, ["json"], lit(5), "warning"),
]);

const compatibilityRows = [
	...existsRows,
	...equalityRows,
	...membershipRows,
	...containsRows,
	...containsAllRows,
	...sizeRows,
	...affixRows,
	...orderedRows,
];

const rowTitle = (entry: CompatibilityRow) =>
	`${entry.operator} ${JSON.stringify(entry.left)} vs ${
		entry.right === undefined
			? entry.exists === undefined
				? "(no value)"
				: String(entry.exists)
			: "literal" in entry.right
				? `literal ${JSON.stringify(entry.right.literal)}`
				: `fact ${JSON.stringify(entry.right.fact)}`
	} -> ${entry.expected}`;

describe("Static analysis rules: operand compatibility for the 14 operators", () => {
	// "Check operand compatibility using the existing 14 operators"
	test("the table covers all 14 operators", () => {
		expect([...new Set(compatibilityRows.map((entry) => entry.operator))].sort()).toEqual(
			[
				"contains",
				"containsAll",
				"endsWith",
				"equals",
				"exists",
				"greaterThan",
				"greaterThanOrEqual",
				"lessThan",
				"lessThanOrEqual",
				"noneOf",
				"notEquals",
				"oneOf",
				"sizeEquals",
				"startsWith",
			].sort(),
		);
	});

	// "report INCOMPATIBLE_OPERANDS error only when no permitted type pair can satisfy an operator's
	// type domain; report POSSIBLY_UNSUPPORTED_OPERANDS warning when some possible pairs cannot,
	// including nonempty-string/nonempty-array/nonnegative-integer restrictions that this simple
	// schema cannot prove"; "incompatible operands at leaf /operator"
	test.each(compatibilityRows.map((entry) => [rowTitle(entry), entry] as const))(
		"%s",
		(_title, entry) => {
			const facts: Record<string, unknown> = { "subject.left": { types: entry.left } };
			let where: Record<string, unknown>;
			if (entry.operator === "exists") {
				where = {
					fact: "subject.left",
					operator: "exists",
					...(entry.exists === undefined ? {} : { value: entry.exists }),
				};
			} else if (entry.right !== undefined && "literal" in entry.right) {
				where = { fact: "subject.left", operator: entry.operator, value: entry.right.literal };
			} else {
				facts["subject.right"] = { types: entry.right?.fact ?? [] };
				where = {
					fact: "subject.left",
					operator: entry.operator,
					value: { fact: "subject.right" },
				};
			}
			const expected: Pair[] =
				entry.expected === "none"
					? []
					: [
							[
								entry.expected === "error"
									? "INCOMPATIBLE_OPERANDS"
									: "POSSIBLY_UNSUPPORTED_OPERANDS",
								`${W}/operator`,
							],
						];
			const schema = schemaOf(facts);
			expect(policyPairs(whereOf(where), schema)).toEqual(expected);
			// "any error prevents output; warnings do not"
			const compiled = compile(whereOf(where), schema);
			expect(compiled.ok).toBe(entry.expected !== "error");
			expect("policy" in compiled).toBe(entry.expected !== "error");
		},
	);

	// "Implicit subject.type,subject.id,resource.type,resource.id are required strings"
	test("implicit identities are analysed as strings", () => {
		expect(
			policyPairs(
				whereOf({ fact: "subject.id", operator: "startsWith", value: "u" }),
				schemaOf({}),
			),
		).toEqual([]);
		expect(
			policyPairs(whereOf({ fact: "resource.type", operator: "lessThan", value: 5 }), schemaOf({})),
		).toEqual([["INCOMPATIBLE_OPERANDS", `${W}/operator`]]);
	});

	// "Optionality alone does not warn: existing fail-closed missing semantics are intentional."
	test("optionality alone does not warn", () => {
		for (const leftRequired of [false, true])
			for (const rightRequired of [false, true]) {
				const schema = schemaOf({
					"subject.left": { types: ["number"], required: leftRequired },
					"subject.right": { types: ["number"], required: rightRequired },
				});
				expect(
					policyPairs(
						whereOf({
							fact: "subject.left",
							operator: "lessThan",
							value: { fact: "subject.right" },
						}),
						schema,
					),
				).toEqual([]);
			}
	});

	// "Conditional branches are never simplified based on schema types"; "All logical nodes are visited"
	test("compatibility is checked in branches that would be skipped at runtime", () => {
		const schema = schemaOf({ "subject.n": decl("number") });
		const where = {
			any: [
				{ fact: "subject.id", operator: "exists" },
				{ not: { fact: "subject.n", operator: "startsWith", value: "a" } },
			],
		};
		expect(policyPairs(whereOf(where), schema)).toEqual([
			["INCOMPATIBLE_OPERANDS", `${W}/any/1/not/operator`],
		]);
	});

	// "A policy accepted without schema remains accepted by Core even if optional authoring checks reject it."
	test("a policy rejected by authoring checks is still accepted by Core", () => {
		const policy = whereOf({ fact: "subject.n", operator: "startsWith", value: "a" });
		expect(compile(policy, schemaOf({ "subject.n": decl("number") })).ok).toBe(false);
		expect(() => defineCore(policy)).not.toThrow();
	});
});

// --------------------------------------------------------------------------------------------
// Duplicate rules
// --------------------------------------------------------------------------------------------

describe("Static analysis rules: DUPLICATE_RULE", () => {
	const schema = () => schemaOf({ "subject.n": decl("number") });
	const read = () => rule();
	const readReordered = () => ({ permission: "doc:read", effect: "allow" });
	const update = () => rule(undefined, { permission: "doc:update" });

	// "emit once on each duplicate after the first, retaining original order and unchanged compiled
	// policy"; "duplicate rule at /roles/role/rules/index"
	test("each canonical duplicate after the first is a warning at its rule pointer", () => {
		const policy = policyOf({ r: role([read(), update(), readReordered(), read()]) });
		expect(policyPairs(policy, schema())).toEqual([
			["DUPLICATE_RULE", "/roles/r/rules/2"],
			["DUPLICATE_RULE", "/roles/r/rules/3"],
		]);
		const compiled = compile(policy, schema());
		expect(compiled.ok).toBe(true);
		expect(compiled.policy).toEqual(defineCore(policy));
		expect((compiled.policy as RolebookPolicy).roles.r?.rules).toHaveLength(4);
	});

	// "compares current exact validated Core rule keys effect,permission,where?,fields?
	// canonicalValueJson, including fields array order"
	test.each([
		[
			"fields in a different order",
			rule(undefined, { fields: ["a", "b"] }),
			rule(undefined, { fields: ["b", "a"] }),
		],
		["a different effect", rule(), rule(undefined, { effect: "deny" })],
		["a where on only one rule", rule(), rule({ fact: "subject.n", operator: "exists" })],
		[
			"different where literals",
			rule({ fact: "subject.n", operator: "equals", value: 1 }),
			rule({ fact: "subject.n", operator: "equals", value: 2 }),
		],
		["fields on only one rule", rule(), rule(undefined, { fields: ["a"] })],
	])("rules with %s are not duplicates", (_name, first, second) => {
		expect(policyPairs(policyOf({ r: role([first, second]) }), schema())).toEqual([]);
	});

	test.each([
		[
			"identical fields",
			rule(undefined, { fields: ["a", "b"] }),
			rule(undefined, { fields: ["a", "b"] }),
		],
		[
			"where objects with different key order",
			rule({ fact: "subject.n", operator: "equals", value: { x: 1, y: 2 } }),
			rule({ value: { y: 2, x: 1 }, operator: "equals", fact: "subject.n" }),
		],
	])("rules with %s are duplicates", (_name, first, second) => {
		expect(policyPairs(policyOf({ r: role([first, second]) }), schema())).toEqual([
			["DUPLICATE_RULE", "/roles/r/rules/1"],
		]);
	});

	// "exact canonical duplicate direct rules in one defining role"
	test("the same rule in different roles or inherited from another role is not a duplicate", () => {
		const policy = policyOf({
			a: role([read()]),
			b: role([read()]),
			c: role([read()], ["a"]),
		});
		expect(policyPairs(policy, schema())).toEqual([]);
	});

	// "per direct rule emit DUPLICATE_RULE (if any) immediately before where traversal"
	test("DUPLICATE_RULE precedes the duplicate rule's own where diagnostics", () => {
		const policy = policyOf({ r: role([rule(ghost()), rule(ghost())]) });
		expect(policyPairs(policy, schema())).toEqual([
			["UNKNOWN_FACT", "/roles/r/rules/0/where/fact"],
			["DUPLICATE_RULE", "/roles/r/rules/1"],
			["UNKNOWN_FACT", "/roles/r/rules/1/where/fact"],
		]);
	});

	// "Duplicates keep original compile/evaluation behavior"; "warnings do not" prevent output
	test("a duplicate-only policy compiles to the Core policy with identical canonical JSON", () => {
		const policy = policyOf({ r: role([read(), read()]) }, "1.0.0");
		const compiled = compile(policy, schema());
		expect(compiled.ok).toBe(true);
		expect(pairs(compiled)).toEqual([["DUPLICATE_RULE", "/roles/r/rules/1"]]);
		expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(
			canonicalPolicyJson(defineCore(policy)),
		);
		expect(compiled.policy).toEqual(defineCore(policy));
	});
});

// --------------------------------------------------------------------------------------------
// Diagnostic order
// --------------------------------------------------------------------------------------------

describe("Diagnostics and bounds: policy diagnostic order", () => {
	// "sorted ... role names using JS UTF-16 code-unit order; rule/condition arrays in declaration
	// order; each leaf left fact then operand fact then compatibility"
	test("leaves are reported depth first in declaration order", () => {
		const schema = schemaOf({
			"subject.n": decl("number"),
			"subject.sn": decl("string", "number"),
		});
		const where = {
			all: [
				ghost(),
				{
					any: [
						{ fact: "subject.n", operator: "startsWith", value: { fact: "subject.phantom" } },
						{ fact: "subject.n", operator: "startsWith", value: "a" },
					],
				},
				{ not: { fact: "subject.sn", operator: "lessThan", value: 5 } },
				{ fact: "subject.ghost2", operator: "equals", value: { fact: "subject.ghost3" } },
			],
		};
		expect(policyPairs(whereOf(where), schema)).toEqual([
			["UNKNOWN_FACT", `${W}/all/0/fact`],
			["UNKNOWN_FACT", `${W}/all/1/any/0/value/fact`],
			["INCOMPATIBLE_OPERANDS", `${W}/all/1/any/1/operator`],
			["POSSIBLY_UNSUPPORTED_OPERANDS", `${W}/all/2/not/operator`],
			["UNKNOWN_FACT", `${W}/all/3/fact`],
			["UNKNOWN_FACT", `${W}/all/3/value/fact`],
		]);
	});

	test("roles are reported in UTF-16 code-unit order, not insertion or locale order", () => {
		const policy = policyOf({
			zeta: role([rule(ghost())]),
			a_b: role([rule(ghost())]),
			Alpha: role([rule(ghost()), rule(ghost("other"))]),
			alpha: role([rule(ghost())]),
			"a.b": role([rule(ghost())]),
			aB: role([rule(ghost())]),
			"a-b": role([rule(ghost())]),
		});
		expect(policyPairs(policy, schemaOf({}))).toEqual([
			["UNKNOWN_FACT", "/roles/Alpha/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/Alpha/rules/1/where/fact"],
			["UNKNOWN_FACT", "/roles/a-b/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/a.b/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/aB/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/a_b/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/alpha/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/zeta/rules/0/where/fact"],
		]);
	});

	// "identical output for identical input"; "Deterministic order"
	test("identical input gives identical output regardless of role insertion order", () => {
		const schema = schemaOf({ "subject.n": decl("number", "string") });
		const roles: [string, unknown][] = [
			["b", role([rule(ghost()), rule(ghost())])],
			["a", role([rule({ fact: "subject.n", operator: "startsWith", value: "x" })])],
			["c", role([rule({ fact: "subject.n", operator: "contains", value: 3 })])],
		];
		const forward = analyze(policyOf(Object.fromEntries(roles)), schema);
		const again = analyze(policyOf(Object.fromEntries(roles)), schema);
		const backward = analyze(policyOf(Object.fromEntries([...roles].reverse())), schema);
		expect(JSON.stringify(again)).toBe(JSON.stringify(forward));
		expect(JSON.stringify(backward)).toBe(JSON.stringify(forward));
	});
});

// --------------------------------------------------------------------------------------------
// compilePolicy output
// --------------------------------------------------------------------------------------------

describe("Public API: compilePolicy output", () => {
	const schema = () => schemaOf({ "subject.n": decl("number"), "resource.owner": decl("string") });
	const policy = () =>
		policyOf(
			{
				owner: role([
					rule({ fact: "resource.owner", operator: "equals", value: { fact: "subject.id" } }),
					rule(
						{ fact: "subject.n", operator: "greaterThan", value: 3 },
						{ permission: "doc:update" },
					),
				]),
				viewer: role([rule(undefined, { fields: ["title"] })], ["owner"]),
			},
			"7.1.0",
		);

	// "Success uses existing definePolicy output with identical canonicalPolicyJson to defining the
	// same input without schema"
	test("a successful compile returns the definePolicy output", () => {
		const compiled = compile(policy(), schema());
		expect(compiled.ok).toBe(true);
		expect(compiled.diagnostics).toEqual([]);
		expect(compiled.truncated).toBe(false);
		expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(
			canonicalPolicyJson(defineCore(policy())),
		);
		expect(compiled.policy).toEqual(defineCore(policy()));
	});

	test("a successful analysis has ok true and no diagnostics", () => {
		expect(analyze(policy(), schema())).toEqual({ ok: true, diagnostics: [], truncated: false });
	});

	// "No mutation between analysis and output can bypass diagnostics."
	test("mutating the caller's policy after the call does not change the returned policy", () => {
		const input = policy() as unknown as { roles: { owner: { rules: unknown[] } } };
		const compiled = compile(input, schema());
		const before = canonicalPolicyJson(compiled.policy as RolebookPolicy);
		input.roles.owner.rules.push(rule(ghost()));
		input.roles.owner.rules[0] = rule(ghost("other"));
		expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(before);
		expect(compiled.policy).not.toBe(input);
	});

	// "Each analyzePolicy/compilePolicy invocation calls definePolicy once on caller input and
	// retains that frozen canonical result for ALL static traversal and returned policy."
	test.each([
		["clean then dirty", false],
		["dirty then clean", true],
	])(
		"a policy whose descriptor reads change (%s) cannot bypass diagnostics",
		(_name, dirtyFirst) => {
			const clean = { r: role([rule()]) };
			const dirty = { r: role([rule(ghost())]) };
			const sequence = dirtyFirst ? [dirty, clean] : [clean, dirty];
			let reads = 0;
			const next = () => sequence[Math.min(reads++, 1)];
			const target = policyOf(clean);
			const proxy = new Proxy(target, {
				getOwnPropertyDescriptor(object, key) {
					if (key === "roles")
						return { value: next(), writable: true, enumerable: true, configurable: true };
					return Reflect.getOwnPropertyDescriptor(object, key);
				},
				get(object, key, receiver) {
					if (key === "roles") return next();
					return Reflect.get(object, key, receiver);
				},
			});
			const compiled = compile(proxy, schemaOf({}));
			if (compiled.ok) {
				expect(pairs(compiled)).toEqual([]);
				expect(pairs(analyze(compiled.policy, schemaOf({})))).toEqual([]);
			} else {
				expect(pairs(compiled)).toEqual([["UNKNOWN_FACT", `${W}/fact`]]);
			}
		},
	);
});

// --------------------------------------------------------------------------------------------
// Shared Core fixtures
// --------------------------------------------------------------------------------------------

interface FixtureCase {
	readonly id: string;
	readonly policyId: string;
	readonly binding: unknown;
	readonly resource: {
		readonly ref: { readonly type: string; readonly id: string };
		readonly ancestors: readonly { readonly type: string; readonly id: string }[];
		readonly attributes?: Readonly<Record<string, unknown>>;
	};
	readonly request: Readonly<Record<string, unknown>>;
	readonly expect: { readonly allowed: boolean; readonly code: string };
}
interface FixtureSuite {
	readonly policies: readonly { readonly id: string; readonly policy: unknown }[];
	readonly cases: readonly FixtureCase[];
}
const suite = JSON.parse(
	readFileSync(
		join(
			import.meta.dir,
			"..",
			"packages",
			"sharing-testkit",
			"fixtures",
			"core-decision-suite-v1.json",
		),
		"utf8",
	),
) as FixtureSuite;

const authoringFixtures = JSON.parse(
	readFileSync(
		join(
			import.meta.dir,
			"..",
			"packages",
			"sharing-testkit",
			"fixtures",
			"core-decision-suite-v1.authoring.json",
		),
		"utf8",
	),
) as { readonly schema: unknown };

/** Declares every non-implicit fact the shared fixture policies read, from the authoring fixtures. */
const fixtureSchema = () => define(authoringFixtures.schema);

function runFixtureCase(policy: RolebookPolicy, entry: FixtureCase, mode: "check" | "explain") {
	const resource =
		entry.resource.attributes === undefined
			? trustedResource(entry.resource.ref, entry.resource.ancestors)
			: trustedResource(entry.resource.ref, entry.resource.ancestors, entry.resource.attributes);
	const bound = createAuthorizer(policy).bind(entry.binding as never);
	const request = { ...entry.request, resource } as never;
	return mode === "check" ? bound.check(request) : bound.explain(request);
}

describe("Ownership, dependencies and acceptance: shared Core fixtures", () => {
	// "canonical compiled policy identity and check/default-explain parity on all shared Core fixtures"
	test("the fixture suite has policies and cases", () => {
		expect(suite.policies.length).toBeGreaterThan(0);
		expect(suite.cases.length).toBeGreaterThan(0);
	});

	test.each(suite.policies.map((entry) => [entry.id, entry.policy] as const))(
		"policy %s compiles with canonical identity and no diagnostics",
		(_id, policy) => {
			const compiled = compile(policy, fixtureSchema());
			expect(compiled.ok).toBe(true);
			expect(compiled.diagnostics).toEqual([]);
			expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(
				canonicalPolicyJson(defineCore(policy)),
			);
			expect(compiled.policy).toEqual(defineCore(policy));
		},
	);

	test.each(suite.cases.map((entry) => [entry.id, entry] as const))(
		"case %s decides the same on the compiled policy",
		(_id, entry) => {
			const source = suite.policies.find((candidate) => candidate.id === entry.policyId);
			expect(source).toBeDefined();
			const compiled = compile(source?.policy, fixtureSchema());
			expect(compiled.ok).toBe(true);
			const authored = compiled.policy as RolebookPolicy;
			const core = defineCore(source?.policy);
			const decision = runFixtureCase(authored, entry, "check");
			expect({ allowed: decision.allowed, code: decision.code as string }).toEqual(entry.expect);
			expect(decision).toEqual(runFixtureCase(core, entry, "check"));
			const explanation = runFixtureCase(authored, entry, "explain");
			expect({ allowed: explanation.allowed, code: explanation.code as string }).toEqual(
				entry.expect,
			);
			expect(explanation).toEqual(runFixtureCase(core, entry, "explain"));
		},
	);
});

// --------------------------------------------------------------------------------------------
// validateFacts
// --------------------------------------------------------------------------------------------

describe("Public API: validateFacts", () => {
	const schema = () =>
		schemaOf({
			"subject.department": required("string"),
			"subject.level": decl("number"),
			"resource.ownerId": required("string"),
			"context.ip": decl("string", "null"),
		});

	// "validates a copied bounded snapshot and performs no authorization"
	test("valid facts pass with no diagnostics and no decision", () => {
		const outcome = validate(
			schema(),
			factsOf({ department: "eng", level: 3 }, { ownerId: "user-1" }, { ip: null }),
		);
		expect(outcome).toEqual({ ok: true, diagnostics: [], truncated: false });
		expect("allowed" in outcome).toBe(false);
		expect("code" in outcome).toBe(false);
	});

	test("the caller's facts are not frozen or changed", () => {
		const facts = factsOf({ department: "eng" }, { ownerId: "o" }, { ip: "1.2.3.4" });
		const before = JSON.stringify(facts);
		validate(schema(), facts);
		expect(JSON.stringify(facts)).toBe(before);
		expect(Object.isFrozen(facts)).toBe(false);
		expect(Object.isFrozen(facts.subject)).toBe(false);
		expect(Object.isFrozen(facts.context)).toBe(false);
	});

	// "Omitted/undefined top-level context follows Core omission"
	test("omitted, undefined and empty context are allowed", () => {
		const base = factsOf({ department: "eng" }, { ownerId: "o" });
		expect(validate(schema(), base).ok).toBe(true);
		expect(validate(schema(), { ...base, context: undefined }).ok).toBe(true);
		expect(validate(schema(), { ...base, context: {} }).ok).toBe(true);
	});

	test("a required context fact is missing when context is omitted", () => {
		const outcome = validate(schemaOf({ "context.tenant": required("string") }), factsOf());
		expect(pairs(outcome)).toEqual([["MISSING_REQUIRED_FACT", "/context/tenant"]]);
	});

	// "Undeclared properties are allowed within Core snapshot bounds and are not removed"
	test("undeclared properties are allowed", () => {
		const outcome = validate(
			schema(),
			factsOf(
				{ department: "eng", extra: { deep: [1, { x: null }] }, other: "y" },
				{ ownerId: "o", flags: [true, false] },
				{ ip: "1.2.3.4", trace: { id: "t" } },
			),
		);
		expect(outcome.ok).toBe(true);
		expect(outcome.diagnostics).toEqual([]);
	});

	// "Core snapshot limits stay authoritative (... 1024 nodes per individual fact-root snapshot)";
	// "Runtime fact validation snapshots roots independently"
	test("each fact root has its own node budget", () => {
		const outcome = validate(
			schemaOf({}),
			factsOf(arraysOf(9, 100), arraysOf(9, 100), arraysOf(9, 100)),
		);
		expect(outcome.ok).toBe(true);
	});

	test("nesting within the Core depth limit is allowed", () => {
		expect(validate(schemaOf({}), factsOf(undefined, undefined, { deep: nestObjects(8) })).ok).toBe(
			true,
		);
	});
});

describe("Public API: validateFacts structural failures", () => {
	const schema = () =>
		schemaOf({
			"subject.department": required("string"),
			"resource.ownerId": required("string"),
			"context.tenant": required("string"),
		});
	const good = () => factsOf({ department: "eng" }, { ownerId: "o" }, { tenant: "t" });
	const expectInvalidFacts = (facts: unknown) => {
		const outcome = validate(schema(), facts);
		expect(pairs(outcome)).toEqual([["INVALID_FACTS", ""]]);
		expect(outcome.ok).toBe(false);
		expect(outcome.truncated).toBe(false);
	};

	// "malformed/missing reserved identities -> one INVALID_FACTS at empty pointer, not per-fact
	// missing/type diagnostics"; "Invalid envelope or identities -> INVALID_FACTS"
	test.each([
		["null facts", null],
		["string facts", "facts"],
		["an empty envelope", {}],
		["a missing subject", { resource: resourceOf() }],
		["a missing resource", { subject: subjectOf() }],
		["an empty subject id", { subject: { type: "user", id: "" }, resource: resourceOf() }],
		[
			"a 129-unit subject id",
			{ subject: { type: "user", id: "u".repeat(129) }, resource: resourceOf() },
		],
		["a numeric subject id", { subject: { type: "user", id: 7 }, resource: resourceOf() }],
		["a malformed subject type", { subject: { type: "9user", id: "u" }, resource: resourceOf() }],
		["a missing subject type", { subject: { id: "u" }, resource: resourceOf() }],
		["an extra subject key", { subject: { ...subjectOf(), roles: [] }, resource: resourceOf() }],
		["non-plain subject attributes", { subject: subjectOf("attrs"), resource: resourceOf() }],
		["array subject attributes", { subject: subjectOf([]), resource: resourceOf() }],
		[
			"a resource without attributes",
			{ subject: subjectOf(), resource: { ref: { type: "doc", id: "d" }, ancestors: [] } },
		],
		[
			"a resource ref without id",
			{ subject: subjectOf(), resource: { ref: { type: "doc" }, ancestors: [], attributes: {} } },
		],
		[
			"a resource ref with an empty id",
			{
				subject: subjectOf(),
				resource: { ref: { type: "doc", id: "" }, ancestors: [], attributes: {} },
			},
		],
		[
			"a resource ref with an extra key",
			{
				subject: subjectOf(),
				resource: { ref: { type: "doc", id: "d", x: 1 }, ancestors: [], attributes: {} },
			},
		],
		[
			"non-array ancestors",
			{
				subject: subjectOf(),
				resource: { ref: { type: "doc", id: "d" }, ancestors: {}, attributes: {} },
			},
		],
		[
			"a malformed ancestor",
			{
				subject: subjectOf(),
				resource: { ref: { type: "doc", id: "d" }, ancestors: [{ type: "ws" }], attributes: {} },
			},
		],
		[
			"17 ancestors",
			{
				subject: subjectOf(),
				resource: {
					ref: { type: "doc", id: "d" },
					ancestors: Array.from({ length: 17 }, (_, index) => ({ type: "ws", id: `w${index}` })),
					attributes: {},
				},
			},
		],
		["an extra resource key", { subject: subjectOf(), resource: { ...resourceOf(), owner: "x" } }],
	])("%s is exactly one INVALID_FACTS at the empty pointer", (_name, facts) => {
		expectInvalidFacts(facts);
	});

	test("a class-instance subject is one INVALID_FACTS", () => {
		class User {
			type = "user";
			id = "u";
		}
		expectInvalidFacts({ subject: new User(), resource: resourceOf() });
	});

	// "Explicit undefined, getters, cycles or unsupported structural values fail validation before
	// per-fact checks even if undeclared"; "undefined nested data is rejected"
	test.each([
		[
			"undefined undeclared subject attribute",
			() => factsOf({ department: "e", extra: undefined }, { ownerId: "o" }, { tenant: "t" }),
		],
		[
			"undefined nested resource attribute",
			() =>
				factsOf({ department: "e" }, { ownerId: "o", nested: { a: undefined } }, { tenant: "t" }),
		],
		[
			"undefined context value",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", x: undefined }),
		],
		[
			"undefined array element",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", list: [1, undefined] }),
		],
		[
			"undefined declared fact",
			() => factsOf({ department: undefined }, { ownerId: "o" }, { tenant: "t" }),
		],
		[
			"a Date value",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", at: new Date(0) }),
		],
		[
			"a Map value",
			() => factsOf({ department: "e", m: new Map() }, { ownerId: "o" }, { tenant: "t" }),
		],
		[
			"a function value",
			() => factsOf({ department: "e" }, { ownerId: "o", f: () => 1 }, { tenant: "t" }),
		],
		[
			"a symbol key",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", [Symbol("s")]: 1 }),
		],
		[
			"an infinite number",
			() =>
				factsOf(
					{ department: "e" },
					{ ownerId: "o" },
					{ tenant: "t", n: Number.POSITIVE_INFINITY },
				),
		],
		["NaN", () => factsOf({ department: "e", n: Number.NaN }, { ownerId: "o" }, { tenant: "t" })],
		["a bigint", () => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", n: 1n })],
		[
			"an unsafe own __proto__ key",
			() =>
				factsOf(
					{ department: "e" },
					{ ownerId: "o" },
					JSON.parse('{"tenant":"t","__proto__":{"x":1}}'),
				),
		],
		[
			"an unsafe key name",
			() => factsOf({ department: "e", "bad key": 1 }, { ownerId: "o" }, { tenant: "t" }),
		],
		[
			"a sparse array",
			() => factsOf({ department: "e" }, { ownerId: "o", list: new Array(2) }, { tenant: "t" }),
		],
		[
			"a 513-unit string",
			() => factsOf({ department: "e" }, { ownerId: "o", s: "x".repeat(513) }, { tenant: "t" }),
		],
		[
			"an object with 65 keys",
			() =>
				factsOf(
					{ department: "e" },
					{ ownerId: "o" },
					{
						tenant: "t",
						wide: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, 0])),
					},
				),
		],
		[
			"a 129-element array",
			() =>
				factsOf(
					{ department: "e" },
					{ ownerId: "o" },
					{ tenant: "t", list: new Array(129).fill(0) },
				),
		],
		[
			"nesting beyond depth 16",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", deep: nestObjects(20) }),
		],
		[
			"more than 1024 nodes in one root",
			() => factsOf({ department: "e" }, { ownerId: "o" }, { tenant: "t", ...arraysOf(11, 100) }),
		],
		["null context", () => ({ ...factsOf({ department: "e" }, { ownerId: "o" }), context: null })],
		["string context", () => ({ ...factsOf({ department: "e" }, { ownerId: "o" }), context: "t" })],
		["array context", () => ({ ...factsOf({ department: "e" }, { ownerId: "o" }), context: [] })],
		[
			"a throwing Proxy context",
			() => ({ ...factsOf({ department: "e" }, { ownerId: "o" }), context: hostile() }),
		],
		[
			"a throwing Proxy attributes bag",
			() => factsOf(hostile(), { ownerId: "o" }, { tenant: "t" }),
		],
		["a throwing Proxy envelope", () => hostile()],
	])("%s is one INVALID_FACTS at the empty pointer", (_name, make) => {
		expectInvalidFacts(make());
	});

	test("a cycle in attributes is one INVALID_FACTS", () => {
		const attributes: Record<string, unknown> = { ownerId: "o" };
		attributes.self = attributes;
		expectInvalidFacts(factsOf({ department: "e" }, attributes, { tenant: "t" }));
	});

	test.each([
		[
			"an undeclared subject attribute",
			(counter: { count: number }) =>
				factsOf(
					withGetter({ department: "e" }, "x", 1, counter),
					{ ownerId: "o" },
					{ tenant: "t" },
				),
		],
		[
			"a declared resource attribute",
			(counter: { count: number }) =>
				factsOf({ department: "e" }, withGetter({}, "ownerId", "o", counter), { tenant: "t" }),
		],
		[
			"a context value",
			(counter: { count: number }) =>
				factsOf(
					{ department: "e" },
					{ ownerId: "o" },
					withGetter({ tenant: "t" }, "x", 1, counter),
				),
		],
		[
			"the envelope subject",
			(counter: { count: number }) =>
				withGetter(
					{ resource: resourceOf({ ownerId: "o" }) },
					"subject",
					subjectOf({ department: "e" }),
					counter,
				),
		],
	])("a getter on %s is one INVALID_FACTS and is never invoked", (_name, make) => {
		const counter = getterCounter();
		expectInvalidFacts(make(counter));
		expect(counter.count).toBe(0);
	});

	test("the structurally valid counterpart passes", () => {
		expect(validate(schema(), good()).ok).toBe(true);
	});
});

describe("Public API: validateFacts per-fact rules", () => {
	// "required defaults false and concerns presence, not non-null"
	const presenceSchema = () =>
		schemaOf({
			"subject.a": decl("string"),
			"subject.b": required("string"),
			"subject.c": required("string", "null"),
			"subject.d": decl("string", "null"),
		});
	test.each([
		["all present and valid", { b: "x", c: null, d: "y", a: "z" }, []],
		["optional facts missing", { b: "x", c: "y" }, []],
		["optional null-typed fact null", { b: "x", c: "y", d: null }, []],
		["required null-typed fact null", { b: "x", c: null }, []],
		[
			"optional non-null fact null",
			{ a: null, b: "x", c: "y" },
			[["FACT_TYPE_MISMATCH", "/subject/a"]],
		],
		["required fact missing", { c: "y" }, [["MISSING_REQUIRED_FACT", "/subject/b"]]],
		["required non-null fact null", { b: null, c: "y" }, [["FACT_TYPE_MISMATCH", "/subject/b"]]],
		["required null-typed fact missing", { b: "x" }, [["MISSING_REQUIRED_FACT", "/subject/c"]]],
		[
			"several problems in sorted path order",
			{ d: 5, a: null },
			[
				["FACT_TYPE_MISMATCH", "/subject/a"],
				["MISSING_REQUIRED_FACT", "/subject/b"],
				["MISSING_REQUIRED_FACT", "/subject/c"],
				["FACT_TYPE_MISMATCH", "/subject/d"],
			],
		],
	])("%s", (_name, attributes, expected) => {
		expect(pairs(validate(presenceSchema(), factsOf(attributes)))).toEqual(expected as Pair[]);
	});

	test("an explicitly undefined fact is a structural failure, not a missing fact", () => {
		expect(pairs(validate(presenceSchema(), factsOf({ b: undefined, c: "y" })))).toEqual([
			["INVALID_FACTS", ""],
		]);
	});

	// "sorted schema paths ... using JS UTF-16 code-unit order"; logical pointers /subject, /resource, /context
	test("diagnostics across roots follow sorted schema path order", () => {
		const schema = schemaOf({
			"subject.a": required("string"),
			"resource.a": required("string"),
			"context.a": required("string"),
		});
		expect(pairs(validate(schema, factsOf({}, {}, {})))).toEqual([
			["MISSING_REQUIRED_FACT", "/context/a"],
			["MISSING_REQUIRED_FACT", "/resource/a"],
			["MISSING_REQUIRED_FACT", "/subject/a"],
		]);
	});

	// "Required child of missing/null parent fails MISSING_REQUIRED_FACT; optional child is absent
	// and passes"; "any missing/null/primitive/array intermediate is untraversable"; "Full missing
	// descendant pointer even if ancestor missing"
	const nestedSchema = () =>
		schemaOf({ "resource.meta.title": required("string"), "resource.meta.note": decl("string") });
	test.each([
		["missing", undefined],
		["null", null],
		["a string", "title"],
		["a number", 5],
		["a boolean", true],
		["an empty array", []],
		["an array of matching objects", [{ title: "x" }]],
		["an empty object", {}],
		["an object with only the optional child", { note: "n" }],
	])("a required child under a parent that is %s is missing at the full pointer", (_name, meta) => {
		const attributes = meta === undefined ? {} : { meta };
		const outcome = validate(nestedSchema(), factsOf(undefined, attributes));
		expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"MISSING_REQUIRED_FACT",
		]);
		expectLogicalPointer(outcome.diagnostics[0]?.pointer, "resource", "meta", "title");
	});

	test("a present required child passes and a wrong-typed child mismatches", () => {
		expect(validate(nestedSchema(), factsOf(undefined, { meta: { title: "t" } })).ok).toBe(true);
		const outcome = validate(nestedSchema(), factsOf(undefined, { meta: { title: 5 } }));
		expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"FACT_TYPE_MISMATCH",
		]);
		expectLogicalPointer(outcome.diagnostics[0]?.pointer, "resource", "meta", "title");
	});

	test("an optional child under a missing parent passes", () => {
		const schema = schemaOf({ "resource.meta.note": decl("string") });
		expect(validate(schema, factsOf(undefined, {})).ok).toBe(true);
		expect(validate(schema, factsOf(undefined, { meta: null })).ok).toBe(true);
		expect(validate(schema, factsOf(undefined, { meta: [] })).ok).toBe(true);
	});

	// "any separately declared ancestor validates independently. Prefix schema constraints still apply."
	test("a separately declared ancestor validates independently of its required child", () => {
		const schema = schemaOf({
			"resource.meta": decl("object"),
			"resource.meta.title": required("string"),
		});
		for (const meta of ["text", null, []]) {
			const outcome = validate(schema, factsOf(undefined, { meta }));
			expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
				"FACT_TYPE_MISMATCH",
				"MISSING_REQUIRED_FACT",
			]);
			expect(outcome.diagnostics[0]?.pointer).toBe("/resource/meta");
			expectLogicalPointer(outcome.diagnostics[1]?.pointer, "resource", "meta", "title");
		}
		const missing = validate(schema, factsOf(undefined, {}));
		expect(missing.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"MISSING_REQUIRED_FACT",
		]);
	});

	test("a nullable declared ancestor that is null only reports the missing child", () => {
		const schema = schemaOf({
			"resource.meta": decl("object", "null"),
			"resource.meta.title": required("string"),
		});
		const outcome = validate(schema, factsOf(undefined, { meta: null }));
		expect(outcome.diagnostics.map((diagnostic) => diagnostic.code)).toEqual([
			"MISSING_REQUIRED_FACT",
		]);
	});

	// "Implicit ... resolve from Subject.type/id and TrustedResource.ref; attribute-bag shadow keys
	// are ignored as in Core"
	test("attribute-bag id and type keys are ignored", () => {
		const schema = schemaOf({ "subject.department": decl("string") });
		expect(
			validate(schema, factsOf({ id: 123, type: null, department: "x" }, { id: [], type: {} })),
		).toEqual({ ok: true, diagnostics: [], truncated: false });
	});

	test("valid attribute-bag identities do not repair an invalid Subject identity", () => {
		const outcome = validate(schemaOf({}), {
			subject: { type: "user", id: "", attributes: { id: "user-1", type: "user" } },
			resource: resourceOf(),
		});
		expect(pairs(outcome)).toEqual([["INVALID_FACTS", ""]]);
	});

	test("valid attribute-bag identities do not repair an invalid resource ref", () => {
		const outcome = validate(schemaOf({}), {
			subject: subjectOf(),
			resource: {
				ref: { type: "doc", id: "" },
				ancestors: [],
				attributes: { id: "d", type: "doc" },
			},
		});
		expect(pairs(outcome)).toEqual([["INVALID_FACTS", ""]]);
	});
});

describe("Public API: validateFacts FACT_TYPE_MISMATCH by declared type", () => {
	// "object means bounded plain JSON object, not arrays/null"; "json ... means any bounded JSON value"
	const rows: [unknown[], unknown, boolean][] = [
		[["string"], "x", true],
		[["string"], "", true],
		[["string"], 5, false],
		[["string"], null, false],
		[["string"], ["x"], false],
		[["string"], {}, false],
		[["number"], 0, true],
		[["number"], -1.5, true],
		[["number"], "1", false],
		[["number"], true, false],
		[["boolean"], false, true],
		[["boolean"], "false", false],
		[["boolean"], 0, false],
		[["null"], null, true],
		[["null"], 0, false],
		[["null"], "", false],
		[["null"], false, false],
		[["object"], {}, true],
		[["object"], { a: [1] }, true],
		[["object"], [], false],
		[["object"], null, false],
		[["object"], "x", false],
		[[ARRAY("string")], [], true],
		[[ARRAY("string")], ["a", "b"], true],
		[[ARRAY("string")], ["a", 1], false],
		[[ARRAY("string")], [["a"]], false],
		[[ARRAY("string")], "a", false],
		[[ARRAY("string")], {}, false],
		[[ARRAY("number")], [1, 2], true],
		[[ARRAY("number")], [1, "2"], false],
		[[ARRAY("boolean")], [true], true],
		[[ARRAY("boolean")], [true, null], false],
		[[ARRAY("null")], [null], true],
		[[ARRAY("null")], [null, 0], false],
		[[ARRAY("json")], [1, "a", null, {}, []], true],
		[[ARRAY("json")], {}, false],
		[[ARRAY("json")], "x", false],
		[["json"], null, true],
		[["json"], 1, true],
		[["json"], "x", true],
		[["json"], true, true],
		[["json"], [], true],
		[["json"], { a: { b: [1] } }, true],
		[["string", "number"], "x", true],
		[["string", "number"], 1, true],
		[["string", "number"], true, false],
		[["object", ARRAY("string")], {}, true],
		[["object", ARRAY("string")], ["a"], true],
		[["object", ARRAY("string")], [1], false],
		[["object", ARRAY("string")], null, false],
	];
	test.each(
		rows.map(
			([types, value, accepted]) =>
				[JSON.stringify(types), JSON.stringify(value), accepted, types, value] as const,
		),
	)("types %s with value %s accepted: %p", (_types, _value, accepted, types, value) => {
		const outcome = validate(
			schemaOf({ "context.v": { types } }),
			factsOf(undefined, undefined, { v: value }),
		);
		expect(pairs(outcome)).toEqual(accepted ? [] : [["FACT_TYPE_MISMATCH", "/context/v"]]);
	});
});

// --------------------------------------------------------------------------------------------
// Diagnostics and bounds: truncation
// --------------------------------------------------------------------------------------------

describe("Diagnostics and bounds: the 128-diagnostic cap", () => {
	const ghostRules = (count: number) =>
		Array.from({ length: count }, (_, index) => rule(ghost(`u${index}`)));

	// "Maximum128 diagnostics with truncated true only if further recordable diagnostic omitted"
	test("exactly 128 diagnostics are not truncated", () => {
		const outcome = analyze(policyOf({ r: role(ghostRules(128)) }), schemaOf({}));
		expect(outcome.diagnostics).toHaveLength(128);
		expect(outcome.truncated).toBe(false);
		expect(outcome.ok).toBe(false);
	});

	test("129 diagnostics are capped at 128 in order with truncated true", () => {
		const outcome = analyze(policyOf({ r: role(ghostRules(129)) }), schemaOf({}));
		expect(outcome.diagnostics).toHaveLength(128);
		expect(outcome.truncated).toBe(true);
		expect(outcome.ok).toBe(false);
		expect(outcome.diagnostics[0]?.pointer).toBe("/roles/r/rules/0/where/fact");
		expect(outcome.diagnostics[127]?.pointer).toBe("/roles/r/rules/127/where/fact");
		const compiled = compile(policyOf({ r: role(ghostRules(129)) }), schemaOf({}));
		expect(pairs(compiled)).toEqual(pairs(outcome));
		expect(compiled.truncated).toBe(true);
	});

	// "Continue counting errors internally so truncated errors cannot yield ok:true"
	test("an error hidden behind 128 warnings still makes ok false and blocks compile", () => {
		const rules = [rule(), ...Array.from({ length: 128 }, () => rule()), rule(ghost())];
		const policy = policyOf({ r: role(rules) });
		for (const outcome of [analyze(policy, schemaOf({})), compile(policy, schemaOf({}))]) {
			expect(outcome.diagnostics).toHaveLength(128);
			expect(outcome.diagnostics.every((diagnostic) => diagnostic.severity === "warning")).toBe(
				true,
			);
			expect(outcome.diagnostics[0]?.pointer).toBe("/roles/r/rules/1");
			expect(outcome.diagnostics[127]?.pointer).toBe("/roles/r/rules/128");
			expect(outcome.truncated).toBe(true);
			expect(outcome.ok).toBe(false);
			expect("policy" in outcome).toBe(false);
		}
	});

	// "ok iff no errors including omitted errors"
	test("only warnings omitted keeps ok true and compile output", () => {
		const policy = policyOf({ r: role([rule(), ...Array.from({ length: 129 }, () => rule())]) });
		const analysis = analyze(policy, schemaOf({}));
		expect(analysis.truncated).toBe(true);
		expect(analysis.ok).toBe(true);
		const compiled = compile(policy, schemaOf({}));
		expect(compiled.truncated).toBe(true);
		expect(compiled.ok).toBe(true);
		expect(canonicalPolicyJson(compiled.policy as RolebookPolicy)).toBe(
			canonicalPolicyJson(defineCore(policy)),
		);
	});

	test("exactly 128 warnings are not truncated and compile", () => {
		const policy = policyOf({ r: role([rule(), ...Array.from({ length: 128 }, () => rule())]) });
		const compiled = compile(policy, schemaOf({}));
		expect(compiled.diagnostics).toHaveLength(128);
		expect(compiled.truncated).toBe(false);
		expect(compiled.ok).toBe(true);
	});

	test("validateFacts caps at 128 with truncated true and ok false", () => {
		const facts = (count: number) =>
			Object.fromEntries(
				Array.from({ length: count }, (_, index) => [
					`context.f${String(index).padStart(3, "0")}`,
					required("string"),
				]),
			);
		const capped = validate(schemaOf(facts(200)), factsOf());
		expect(capped.diagnostics).toHaveLength(128);
		expect(capped.truncated).toBe(true);
		expect(capped.ok).toBe(false);
		expect(capped.diagnostics[0]?.pointer).toBe("/context/f000");
		const exact = validate(schemaOf(facts(128)), factsOf());
		expect(exact.diagnostics).toHaveLength(128);
		expect(exact.truncated).toBe(false);
	});
});

// --------------------------------------------------------------------------------------------
// Diagnostics and bounds: no literal leakage and determinism
// --------------------------------------------------------------------------------------------

describe("Diagnostics and bounds: no diagnostic reveals literals", () => {
	// "Messages static templates by code, never literals, raw values, exception text or attributes"
	test("policy literals and versions never appear in policy diagnostics", () => {
		const schema = schemaOf({ "subject.n": decl("number", "string"), "subject.s": decl("string") });
		const policy = policyOf(
			{
				r: role([
					rule({ fact: "subject.n", operator: "startsWith", value: SECRET }),
					rule({ fact: "subject.ghost", operator: "equals", value: { nested: [SECRET] } }),
					rule({ fact: "subject.s", operator: "lessThan", value: 5 }),
					rule({ fact: "subject.s", operator: "lessThan", value: 5 }),
					rule({ fact: "subject.n", operator: "oneOf", value: [SECRET, 1] }),
				]),
			},
			SECRET,
		);
		const outcomes = [analyze(policy, schema), compile(policy, schema)];
		for (const outcome of outcomes) {
			expect(outcome.diagnostics.length).toBeGreaterThan(0);
			expect(JSON.stringify(outcome.diagnostics)).not.toContain(SECRET);
		}
	});

	test("Core exception text carrying a secret never reaches INVALID_POLICY", () => {
		let coreMessage = "";
		try {
			defineCore(hostile());
		} catch (error) {
			coreMessage = (error as Error).message;
		}
		expect(coreMessage).toContain(SECRET);
		for (const outcome of [analyze(hostile(), schemaOf({})), compile(hostile(), schemaOf({}))])
			expect(JSON.stringify(outcome)).not.toContain(SECRET);
	});

	test("schema values and trap errors never appear in FactSchemaError output", () => {
		const inputs: unknown[] = [
			{ ...schemaInput({}), version: SECRET },
			{ ...schemaInput({}), format: SECRET },
			{ ...schemaInput({}), description: SECRET },
			schemaInput({}, `${SECRET} id`),
			schemaInput({ "subject.a": decl(SECRET) }),
			schemaInput({ "subject.a": { types: ["string"], default: SECRET } }),
			schemaInput({ "subject.a": { types: [{ array: SECRET }] } }),
			hostile(),
		];
		for (const input of inputs) {
			const failure = rejectSchema(input);
			expect(JSON.stringify(failure.diagnostics)).not.toContain(SECRET);
			expect(failure.message).not.toContain(SECRET);
		}
	});

	test("fact values and trap errors never appear in validateFacts output", () => {
		const schema = schemaOf({ "subject.n": decl("number"), "context.list": decl(ARRAY("number")) });
		const outcomes = [
			validate(schema, factsOf({ n: SECRET, other: SECRET }, { x: SECRET }, { list: [SECRET] })),
			validate(schema, factsOf({ n: 1 }, undefined, hostile())),
			validate(schema, factsOf({ n: 1, [`${SECRET} key`]: 1 })),
		];
		for (const outcome of outcomes) {
			expect(outcome.diagnostics.length).toBeGreaterThan(0);
			expect(JSON.stringify(outcome)).not.toContain(SECRET);
		}
	});

	// "Message text fixed per-code templates ... without interpolation"
	test("messages do not interpolate role names, fact paths or rule indexes", () => {
		const outcome = analyze(
			policyOf({
				rq7: role([rule(ghost("alphaFact"))]),
				rz8: role([rule(), rule(ghost("betaFact"), { permission: "doc:update" })]),
			}),
			schemaOf({}),
		);
		expect(outcome.diagnostics).toHaveLength(2);
		const [first, second] = outcome.diagnostics;
		expect(first?.message).toBe(second?.message ?? "");
		for (const diagnostic of outcome.diagnostics)
			for (const fragment of ["alphaFact", "betaFact", "rq7", "rz8"])
				expect(diagnostic.message).not.toContain(fragment);
	});
});

describe("Diagnostics and bounds: determinism and freezing", () => {
	// "Deterministic order"; "All output recursively frozen."
	test("identical validateFacts input gives identical frozen output", () => {
		const schema = schemaOf({
			"subject.b": required("number"),
			"subject.a": decl("string"),
			"resource.meta.title": required("string"),
		});
		const make = () => factsOf({ a: 5 }, { meta: null });
		const first = validate(schema, make());
		const second = validate(schema, make());
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		expect(deepFrozen(first)).toBe(true);
	});

	test("analysis and compile failures are deeply frozen", () => {
		const policy = whereOf({ fact: "subject.ghost", operator: "exists" });
		expect(deepFrozen(analyze(policy, schemaOf({})))).toBe(true);
		expect(deepFrozen(compile(policy, schemaOf({})))).toBe(true);
	});

	test("a successful compile result is deeply frozen", () => {
		expect(
			deepFrozen(compile(whereOf({ fact: "subject.id", operator: "exists" }), schemaOf({}))),
		).toBe(true);
	});
});

// --------------------------------------------------------------------------------------------
// toEditorDiagnostics
// --------------------------------------------------------------------------------------------

describe("Public API: toEditorDiagnostics", () => {
	const valid = (overrides: Record<string, unknown> = {}) => ({
		severity: "error",
		code: "UNKNOWN_FACT",
		pointer: "/roles/r/rules/0/where/fact",
		message: "m",
		...overrides,
	});
	const expectInvalid = (input: unknown) => {
		let caught: unknown;
		try {
			editor(input);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect((caught as Error).message).toBe(INVALID_DIAGNOSTICS);
	};

	// "maps each diagnostic to {pointer,severity,code,message}"; "freezes fresh copies preserving order"
	test("module diagnostics map to frozen fresh copies in order", () => {
		const schema = schemaOf({ "subject.n": decl("number", "string") });
		const policy = policyOf({
			r: role([
				rule(ghost()),
				rule(ghost()),
				rule({ fact: "subject.n", operator: "lessThan", value: 1 }),
			]),
		});
		const source = analyze(policy, schema).diagnostics;
		expect(source.length).toBeGreaterThan(2);
		const mapped = editor(source);
		expect(mapped).not.toBe(source);
		expect(Object.isFrozen(mapped)).toBe(true);
		expect(mapped).toHaveLength(source.length);
		mapped.forEach((entry, index) => {
			const original = source[index];
			expect(entry).not.toBe(original);
			expect(Object.isFrozen(entry)).toBe(true);
			expect(sortedOwnKeys(entry)).toEqual(DIAGNOSTIC_KEYS);
			expect(entry).toEqual({
				pointer: original?.pointer ?? "",
				severity: original?.severity ?? "",
				code: original?.code ?? "",
				message: original?.message ?? "",
			});
		});
	});

	test("hand-built diagnostics for every code are accepted and the input is left unfrozen", () => {
		const input = [
			...ERROR_CODES.map((code) => valid({ code, severity: "error" })),
			...WARNING_CODES.map((code) => valid({ code, severity: "warning", pointer: "" })),
		];
		const before = JSON.parse(JSON.stringify(input));
		const mapped = editor(input);
		expect(mapped).toEqual(before);
		expect(input).toEqual(before);
		expect(Object.isFrozen(input)).toBe(false);
		expect(Object.isFrozen(input[0])).toBe(false);
		expect(mapped.map((entry) => entry.code)).toEqual([...ERROR_CODES, ...WARNING_CODES]);
	});

	test("an empty list maps to an empty frozen list", () => {
		const mapped = editor([]);
		expect(mapped).toEqual([]);
		expect(Object.isFrozen(mapped)).toBe(true);
	});

	// "Diagnostic messages <=160 UTF-16 units, pointers <=2048"
	test("a message of 160 units and a pointer of 2048 units are accepted", () => {
		const entry = valid({ message: "m".repeat(160), pointer: `/${"p".repeat(2047)}` });
		expect(editor([entry])).toEqual([entry]);
	});

	// "malformed or >128entries throws TypeError fixed message "Invalid diagnostics""
	test("128 entries are accepted and 129 are rejected", () => {
		expect(editor(Array.from({ length: 128 }, () => valid()))).toHaveLength(128);
		expectInvalid(Array.from({ length: 129 }, () => valid()));
	});

	test.each([
		["null", null],
		["undefined", undefined],
		["a string", "diagnostics"],
		["a plain object", valid()],
		["an array-like object", { length: 1, 0: valid() }],
		["a null entry", [null]],
		["a numeric entry", [5]],
		["an entry missing message", [{ severity: "error", code: "UNKNOWN_FACT", pointer: "" }]],
		["an entry with an extra key", [valid({ extra: 1 })]],
		["an unknown severity", [valid({ severity: "info" })]],
		["a capitalized severity", [valid({ severity: "Error" })]],
		["an unknown code", [valid({ code: "NOPE" })]],
		["a warning-severity error code", [valid({ severity: "warning", code: "UNKNOWN_FACT" })]],
		["an error-severity warning code", [valid({ severity: "error", code: "DUPLICATE_RULE" })]],
		["a 161-unit message", [valid({ message: "m".repeat(161) })]],
		["a 2049-unit pointer", [valid({ pointer: `/${"p".repeat(2048)}` })]],
		["a numeric message", [valid({ message: 5 })]],
		["a null pointer", [valid({ pointer: null })]],
		["a symbol key", [{ ...valid(), [Symbol("s")]: 1 }]],
		["a sparse list", new Array(1)],
		["a throwing Proxy list", hostile([])],
		["a throwing Proxy entry", [hostile()]],
	])("%s throws TypeError Invalid diagnostics", (_name, input) => {
		expectInvalid(input);
	});

	test("accessors throw TypeError and are never invoked", () => {
		const counter = getterCounter();
		const entry: Record<string, unknown> = { severity: "error", code: "UNKNOWN_FACT", pointer: "" };
		withGetter(entry, "message", "m", counter);
		expectInvalid([entry]);
		const list: unknown[] = [valid()];
		withGetter(list, "0", valid(), counter);
		expectInvalid(list);
		expect(counter.count).toBe(0);
	});

	test("a secret in a malformed entry does not reach the error", () => {
		let caught: unknown;
		try {
			editor([valid({ message: SECRET.repeat(20) })]);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(TypeError);
		expect(String((caught as Error).message)).toBe(INVALID_DIAGNOSTICS);
	});
});
