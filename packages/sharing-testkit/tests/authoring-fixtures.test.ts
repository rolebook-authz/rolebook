/**
 * ROLEBOOK-87 authoring fixtures: `fixtures/core-decision-suite-v1.authoring.json` holds the
 * `@rolebook/core/authoring` expectations for the shared ROLEBOOK-66 Core decision suite, keyed by the
 * suite's own policy and case ids. The suite itself is read, never copied or changed, and the
 * ROLEBOOK-11 runner never reads the authoring file. The format is specified in
 * docs/conformance/core-authoring-fixtures-v1.md.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BindInput,
	canonicalPolicyJson,
	type CheckRequest,
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import {
	analyzePolicy,
	compilePolicy,
	defineFactSchema,
	type FactSchema,
	validateFacts,
} from "@rolebook/core/authoring";
import { parseFixtureSuiteBytes, preflightFixtureSuite } from "../src/core-decision-fixtures.js";
import { CoreFixtureRunnerError } from "../src/core-decision-report.js";

const FIXTURES = join(import.meta.dir, "..", "fixtures");
const SUITE_FILE = join(FIXTURES, "core-decision-suite-v1.json");
const AUTHORING_FILE = join(FIXTURES, "core-decision-suite-v1.authoring.json");

const AUTHORING_FORMAT = "rolebook-authoring-fixtures";
const RESERVED_FACTS = new Set(["subject.type", "subject.id", "resource.type", "resource.id"]);
const DIAGNOSTIC_CODES = new Set([
	"INVALID_SCHEMA",
	"INVALID_POLICY",
	"UNKNOWN_FACT",
	"INCOMPATIBLE_OPERANDS",
	"POSSIBLY_UNSUPPORTED_OPERANDS",
	"DUPLICATE_RULE",
	"INVALID_FACTS",
	"MISSING_REQUIRED_FACT",
	"FACT_TYPE_MISMATCH",
]);

interface SharedCase {
	readonly id: string;
	readonly policyId: string;
	readonly binding: BindInput;
	readonly resource: {
		readonly ref: { readonly type: string; readonly id: string };
		readonly ancestors: readonly { readonly type: string; readonly id: string }[];
		readonly attributes?: Readonly<Record<string, unknown>>;
	};
	readonly request: Readonly<Record<string, unknown>>;
	readonly expect: { readonly allowed: boolean; readonly code: string };
}
interface SharedSuite {
	readonly format: string;
	readonly version: number;
	readonly suiteId: string;
	readonly policies: readonly { readonly id: string; readonly policy: unknown }[];
	readonly cases: readonly SharedCase[];
}

interface ExpectedDiagnostic {
	readonly severity: string;
	readonly code: string;
	readonly pointer: string;
}
interface Expectation {
	readonly ok: boolean;
	readonly diagnostics: readonly ExpectedDiagnostic[];
}
interface AuthoringFixtures {
	readonly format: string;
	readonly version: number;
	readonly suiteId: string;
	readonly schema: unknown;
	readonly policies: readonly { readonly id: string; readonly analysis: Expectation }[];
	readonly cases: readonly { readonly id: string; readonly validateFacts: Expectation }[];
}

const suite = JSON.parse(readFileSync(SUITE_FILE, "utf8")) as SharedSuite;
const authoringBytes = readFileSync(AUTHORING_FILE);
const fixtures = JSON.parse(authoringBytes.toString("utf8")) as AuthoringFixtures;

const keysOf = (value: unknown): string[] => {
	expect(value !== null && typeof value === "object" && !Array.isArray(value)).toBe(true);
	return Object.keys(value as object).sort();
};

/** An expectation is closed: `ok` and an ordered list of `severity`/`code`/`pointer` entries. */
function checkExpectation(value: Expectation): void {
	expect(keysOf(value)).toEqual(["diagnostics", "ok"]);
	expect(typeof value.ok).toBe("boolean");
	expect(Array.isArray(value.diagnostics)).toBe(true);
	for (const diagnostic of value.diagnostics) {
		expect(keysOf(diagnostic)).toEqual(["code", "pointer", "severity"]);
		expect(["error", "warning"]).toContain(diagnostic.severity);
		expect(DIAGNOSTIC_CODES.has(diagnostic.code)).toBe(true);
		expect(typeof diagnostic.pointer).toBe("string");
	}
}

/** The contract part of a result: message text is deliberately left out. */
function observed(result: {
	readonly ok: boolean;
	readonly diagnostics: readonly ExpectedDiagnostic[];
	readonly truncated: boolean;
}): Expectation {
	// The fixtures never describe truncated output, so a truncated result is always a failure.
	expect(result.truncated).toBe(false);
	return {
		ok: result.ok,
		diagnostics: result.diagnostics.map(({ severity, code, pointer }) => ({
			severity,
			code,
			pointer,
		})),
	};
}

/** Every fact path a compiled policy's `where` nodes read, as a left fact or an operand fact. */
function referencedFacts(policy: RolebookPolicy): Set<string> {
	const facts = new Set<string>();
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) return node.forEach(visit);
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (typeof record.fact === "string") facts.add(record.fact);
		for (const value of Object.values(record)) visit(value);
	};
	visit(policy.roles);
	return facts;
}

/** The same resource construction the ROLEBOOK-11 runner performs during preflight. */
function resourceOf(entry: SharedCase): TrustedResource {
	return entry.resource.attributes === undefined
		? trustedResource(entry.resource.ref, entry.resource.ancestors)
		: trustedResource(entry.resource.ref, entry.resource.ancestors, entry.resource.attributes);
}

/** Map a shared case onto `validateFacts`: the bound subject, the resource and the request context. */
function factsOf(entry: SharedCase) {
	const facts: {
		subject: BindInput["subject"];
		resource: TrustedResource;
		context?: Readonly<Record<string, unknown>>;
	} = { subject: entry.binding.subject, resource: resourceOf(entry) };
	if (Object.hasOwn(entry.request, "context"))
		facts.context = entry.request.context as Readonly<Record<string, unknown>>;
	return facts;
}

/** One `check` or default `explain` call on a fresh authorizer, as the runner evaluates a case. */
function decide(policy: RolebookPolicy, entry: SharedCase, mode: "check" | "explain") {
	let internalErrors = 0;
	const bound = createAuthorizer(policy, {
		onInternalError: () => {
			internalErrors++;
		},
	}).bind(entry.binding);
	const request = { ...entry.request, resource: resourceOf(entry) } as CheckRequest;
	const decision = mode === "check" ? bound.check(request) : bound.explain(request);
	expect(internalErrors).toBe(0);
	return decision;
}

const schema = (): FactSchema => defineFactSchema(fixtures.schema);
const sharedPolicy = (id: string): unknown => {
	const source = suite.policies.find((entry) => entry.id === id);
	expect(source).toBeDefined();
	return source?.policy;
};

describe("ROLEBOOK-87 authoring fixtures: file contract", () => {
	test("the file is a closed v1 document that references the shared suite by id", () => {
		expect(keysOf(fixtures)).toEqual([
			"cases",
			"format",
			"policies",
			"schema",
			"suiteId",
			"version",
		]);
		expect(fixtures.format).toBe(AUTHORING_FORMAT);
		expect(fixtures.version).toBe(1);
		expect(suite.format).toBe("rolebook-core-fixtures");
		expect(suite.version).toBe(1);
		expect(fixtures.suiteId).toBe(suite.suiteId);
	});

	test("the ROLEBOOK-11 runner rejects the file as a decision suite", () => {
		expect(fixtures.format).not.toBe(suite.format);
		let caught: unknown;
		try {
			preflightFixtureSuite(parseFixtureSuiteBytes(new Uint8Array(authoringBytes)));
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(CoreFixtureRunnerError);
		expect((caught as CoreFixtureRunnerError).code).toBe("INPUT_INVALID");
	});

	test("policy entries name exactly the shared policy ids, in suite order", () => {
		expect(fixtures.policies.map((entry) => entry.id)).toEqual(
			suite.policies.map((entry) => entry.id),
		);
		for (const entry of fixtures.policies) {
			expect(keysOf(entry)).toEqual(["analysis", "id"]);
			checkExpectation(entry.analysis);
			// Parity is required on every shared policy, so each one must compile under the schema.
			expect(entry.analysis.ok).toBe(true);
		}
	});

	test("case entries name exactly the shared case ids, in suite order", () => {
		expect(fixtures.cases.map((entry) => entry.id)).toEqual(suite.cases.map((entry) => entry.id));
		for (const entry of fixtures.cases) {
			expect(keysOf(entry)).toEqual(["id", "validateFacts"]);
			checkExpectation(entry.validateFacts);
		}
	});

	test("the schema is accepted by defineFactSchema and declares every fact the policies read", () => {
		const facts = schema().facts as Readonly<Record<string, unknown>>;
		for (const entry of suite.policies) {
			const defined = definePolicy(entry.policy as never) as RolebookPolicy;
			for (const path of referencedFacts(defined))
				if (!RESERVED_FACTS.has(path)) expect(Object.hasOwn(facts, path)).toBe(true);
		}
	});
});

describe("ROLEBOOK-87 authoring fixtures: shared policies", () => {
	test.each(fixtures.policies.map((entry) => [entry.id, entry.analysis] as const))(
		"policy %s analyzes and compiles as expected with canonical identity",
		(id, expected) => {
			const policy = sharedPolicy(id);
			expect(observed(analyzePolicy(policy, schema()))).toEqual(expected);
			const compiled = compilePolicy(policy, schema());
			expect(observed(compiled)).toEqual(expected);
			expect(compiled.ok).toBe(true);
			if (!compiled.ok) return;
			const defined = definePolicy(policy as never) as RolebookPolicy;
			expect(canonicalPolicyJson(compiled.policy)).toBe(canonicalPolicyJson(defined));
		},
	);
});

describe("ROLEBOOK-87 authoring fixtures: shared cases", () => {
	test.each(fixtures.cases.map((entry) => [entry.id, entry.validateFacts] as const))(
		"case %s validates facts as expected and decides the same on the compiled policy",
		(id, expected) => {
			const entry = suite.cases.find((candidate) => candidate.id === id);
			expect(entry).toBeDefined();
			if (entry === undefined) return;
			expect(observed(validateFacts(schema(), factsOf(entry)))).toEqual(expected);

			const policy = sharedPolicy(entry.policyId);
			const compiled = compilePolicy(policy, schema());
			expect(compiled.ok).toBe(true);
			if (!compiled.ok) return;
			const defined = definePolicy(policy as never) as RolebookPolicy;
			for (const mode of ["check", "explain"] as const) {
				const authored = decide(compiled.policy, entry, mode);
				expect({ allowed: authored.allowed, code: authored.code as string }).toEqual(entry.expect);
				expect(authored).toEqual(decide(defined, entry, mode));
			}
		},
	);
});
