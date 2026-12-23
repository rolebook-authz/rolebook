import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	analyzePolicy,
	compilePolicy,
	defineFactSchema,
	type DiagnosticCode,
} from "../src/authoring";
import {
	canonicalPolicyJson,
	createAuthorizer,
	definePolicy,
	type RolebookPolicy,
	trustedResource,
} from "../src/index";

const schema = defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "analysis",
	facts: {
		"subject.s": { types: ["string"] },
		"subject.n": { types: ["number"] },
		"subject.b": { types: ["boolean"] },
		"subject.z": { types: ["null"] },
		"subject.o": { types: ["object"] },
		"subject.a": { types: [{ array: "string" }] },
		"subject.j": { types: ["json"] },
		"subject.sn": { types: ["string", "number"] },
		"subject.sz": { types: ["string", "null"] },
		"subject.sa": { types: ["string", { array: "number" }] },
		"subject.on": { types: ["object", "null"] },
		"resource.owner": { types: ["object"] },
		"resource.owner.id": { types: ["string"], required: true },
		"resource.data": { types: ["json"] },
		"context.ip": { types: ["string"] },
	},
});

const resources = { document: { actions: ["read", "update"] } };
const policyWith = (rules: unknown[], extraRoles: Record<string, unknown> = {}) => ({
	resources,
	roles: { member: { scope: "document", rules }, ...extraRoles },
});
const allow = (where?: unknown) =>
	where === undefined
		? { effect: "allow", permission: "document:read" }
		: { effect: "allow", permission: "document:read", where };
const leaf = (fact: string, operator: string, value?: unknown) =>
	value === undefined && operator === "exists" ? { fact, operator } : { fact, operator, value };
const ref = (fact: string) => ({ fact });

/** `[code, pointer]` pairs for a single-leaf rule. */
function leafFindings(condition: unknown): [DiagnosticCode, string][] {
	const result = analyzePolicy(policyWith([allow(condition)]), schema);
	return result.diagnostics.map((entry) => [entry.code, entry.pointer]);
}

const AT = "/roles/member/rules/0/where";
const ok: [DiagnosticCode, string][] = [];
const error: [DiagnosticCode, string][] = [["INCOMPATIBLE_OPERANDS", `${AT}/operator`]];
const warning: [DiagnosticCode, string][] = [["POSSIBLY_UNSUPPORTED_OPERANDS", `${AT}/operator`]];

function expectDeepFrozen(value: unknown, seen = new Set<unknown>()): void {
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	expect(Object.isFrozen(value)).toBe(true);
	for (const key of Reflect.ownKeys(value))
		expectDeepFrozen((value as Record<PropertyKey, unknown>)[key], seen);
}

describe("operator compatibility", () => {
	const cases: Record<string, [string, unknown, [DiagnosticCode, string][]][]> = {
		exists: [
			["subject.s", undefined, ok],
			["subject.z", undefined, ok],
			["subject.j", true, ok],
			["subject.a", false, ok],
		],
		equals: [
			["subject.s", "x", ok],
			["subject.z", "x", ok],
			["subject.s", ref("subject.n"), ok],
			["subject.o", [1, "x"], ok],
			["subject.j", { nested: true }, ok],
			["subject.id", ref("context.ip"), ok],
		],
		notEquals: [
			["subject.b", 1, ok],
			["subject.sa", ref("subject.on"), ok],
		],
		oneOf: [
			["subject.s", ["a", 1, null], ok],
			["subject.o", [{}], ok],
			["subject.s", ref("subject.a"), warning],
			["subject.s", ref("subject.sa"), warning],
			["subject.s", ref("subject.j"), warning],
			["subject.s", ref("subject.s"), error],
			["subject.s", ref("subject.on"), error],
		],
		noneOf: [
			["subject.n", ["a"], ok],
			["subject.n", ref("subject.a"), warning],
			["subject.n", ref("subject.n"), error],
		],
		contains: [
			["subject.a", "x", ok],
			["subject.a", "", ok],
			["subject.a", 5, ok],
			["subject.a", ref("subject.n"), ok],
			["subject.s", "x", ok],
			["subject.s", "", error],
			["subject.s", ["x"], error],
			["subject.s", ref("subject.s"), warning],
			["subject.s", ref("subject.n"), error],
			["subject.n", "x", error],
			["subject.o", "x", error],
			["subject.sa", "x", ok],
			["subject.sa", "", warning],
			["subject.sa", 1, warning],
			["subject.sn", "x", warning],
			["subject.sz", ref("subject.sn"), warning],
			["subject.j", 5, warning],
		],
		containsAll: [
			["subject.a", ["x"], ok],
			["subject.a", ref("subject.a"), warning],
			["subject.a", ref("subject.sa"), warning],
			["subject.a", ref("subject.s"), error],
			["subject.s", ["x"], error],
			["subject.sa", ["x"], warning],
			["subject.j", ["x"], warning],
		],
		sizeEquals: [
			["subject.s", 3, ok],
			["subject.a", 0, ok],
			["subject.sa", 2, ok],
			["subject.n", 3, error],
			["subject.o", 3, error],
			["subject.sn", 3, warning],
			["subject.s", ref("subject.n"), warning],
			["subject.s", ref("subject.s"), error],
			["subject.s", ref("subject.sn"), warning],
		],
		startsWith: [
			["subject.s", "a", ok],
			["subject.id", "user_", ok],
			["subject.n", "a", error],
			["subject.a", "a", error],
			["subject.sz", "a", warning],
			["subject.s", ref("subject.s"), warning],
			["subject.s", ref("subject.n"), error],
			["subject.s", ref("context.ip"), warning],
		],
		endsWith: [
			["resource.type", "doc", ok],
			["subject.j", "a", warning],
			["subject.b", "a", error],
			["subject.s", ref("subject.sz"), warning],
		],
		lessThan: [
			["subject.n", 1, ok],
			["subject.s", "a", ok],
			["subject.n", "a", error],
			["subject.b", 1, error],
			["subject.z", 1, error],
			["subject.sn", 1, warning],
			["subject.j", 1, warning],
			["subject.n", ref("subject.n"), ok],
			["subject.s", ref("subject.id"), ok],
			["subject.n", ref("subject.sn"), warning],
			["subject.s", ref("subject.n"), error],
			["resource.type", 1, error],
		],
		lessThanOrEqual: [
			["subject.n", 1.5, ok],
			["subject.a", 1, error],
		],
		greaterThan: [
			["subject.s", "m", ok],
			["subject.sz", "m", warning],
		],
		greaterThanOrEqual: [
			["subject.n", -1, ok],
			["subject.o", ref("subject.o"), error],
		],
	};

	test("covers all 14 operators", () => {
		expect(Object.keys(cases).sort()).toEqual(
			[
				"exists",
				"equals",
				"notEquals",
				"oneOf",
				"noneOf",
				"contains",
				"containsAll",
				"sizeEquals",
				"startsWith",
				"endsWith",
				"lessThan",
				"lessThanOrEqual",
				"greaterThan",
				"greaterThanOrEqual",
			].sort(),
		);
	});

	for (const [operator, entries] of Object.entries(cases))
		test(operator, () => {
			for (const [fact, value, expected] of entries) {
				const findings = leafFindings(leaf(fact, operator, value));
				expect({ fact, value, findings }).toEqual({ fact, value, findings: expected });
			}
		});

	test("a declared null, but not optionality, makes ordered operands partially supported", () => {
		const optional = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "optional",
			facts: {
				"context.count": { types: ["number"] },
				"context.required": { types: ["number"], required: true },
			},
		});
		const result = analyzePolicy(
			policyWith([
				allow({
					all: [
						leaf("context.count", "greaterThan", 1),
						leaf("context.required", "greaterThan", ref("context.count")),
					],
				}),
			]),
			optional,
		);
		expect(result).toEqual({ ok: true, diagnostics: [], truncated: false });
	});
});

describe("unknown facts", () => {
	test("reports the left fact, then the operand fact, and suppresses compatibility", () => {
		expect(leafFindings(leaf("subject.missing", "lessThan", ref("context.missing")))).toEqual([
			["UNKNOWN_FACT", `${AT}/fact`],
			["UNKNOWN_FACT", `${AT}/value/fact`],
		]);
		expect(leafFindings(leaf("subject.missing", "startsWith", ref("subject.n")))).toEqual([
			["UNKNOWN_FACT", `${AT}/fact`],
		]);
		expect(leafFindings(leaf("subject.b", "startsWith", ref("subject.missing")))).toEqual([
			["UNKNOWN_FACT", `${AT}/value/fact`],
		]);
		expect(leafFindings(leaf("subject.missing", "lessThan", "a"))).toEqual([
			["UNKNOWN_FACT", `${AT}/fact`],
		]);
		expect(leafFindings(leaf("subject.missing", "exists"))).toEqual([
			["UNKNOWN_FACT", `${AT}/fact`],
		]);
	});

	test("paths must be declared exactly; object and json declare no descendants", () => {
		for (const fact of [
			"subject.o.name",
			"subject.j.deep",
			"resource.data.x",
			"resource.owner.id.more",
			"subject.attributes",
			"context.type",
			"context.id",
			"resource.ref",
			"resource.ancestors",
		])
			expect(leafFindings(leaf(fact, "exists"))).toEqual([["UNKNOWN_FACT", `${AT}/fact`]]);
		expect(leafFindings(leaf("resource.owner.id", "equals", "x"))).toEqual([]);
		for (const fact of ["subject.type", "subject.id", "resource.type", "resource.id"])
			expect(leafFindings(leaf(fact, "startsWith", "x"))).toEqual([]);
	});

	test("every branch is visited regardless of runtime short circuits", () => {
		const condition = {
			any: [
				leaf("subject.s", "exists"),
				{ not: leaf("subject.ghost1", "exists") },
				{
					all: [
						leaf("subject.n", "lessThan", -1),
						{ none: [leaf("subject.ghost2", "equals", 1), leaf("subject.s", "lessThan", 1)] },
					],
				},
			],
		};
		expect(leafFindings(condition)).toEqual([
			["UNKNOWN_FACT", `${AT}/any/1/not/fact`],
			["UNKNOWN_FACT", `${AT}/any/2/all/1/none/0/fact`],
			["INCOMPATIBLE_OPERANDS", `${AT}/any/2/all/1/none/1/operator`],
		]);
	});
});

describe("rule traversal, duplicates and ordering", () => {
	test("duplicate direct rules warn once per repeat, before that rule's where, without rewriting", () => {
		const unknown = allow(leaf("subject.ghost", "exists"));
		const input = policyWith([
			unknown,
			allow(),
			{ where: leaf("subject.ghost", "exists"), permission: "document:read", effect: "allow" },
			allow(),
			{ effect: "deny", permission: "document:read" },
			{ ...allow(), fields: ["a", "b"] },
			{ ...allow(), fields: ["b", "a"] },
			{ ...allow(), fields: ["a", "b"] },
		]);
		const result = analyzePolicy(input, schema);
		expect(result.diagnostics.map((entry) => [entry.code, entry.pointer, entry.severity])).toEqual([
			["UNKNOWN_FACT", "/roles/member/rules/0/where/fact", "error"],
			["DUPLICATE_RULE", "/roles/member/rules/2", "warning"],
			["UNKNOWN_FACT", "/roles/member/rules/2/where/fact", "error"],
			["DUPLICATE_RULE", "/roles/member/rules/3", "warning"],
			["DUPLICATE_RULE", "/roles/member/rules/7", "warning"],
		]);
		const warningsOnly = policyWith([allow(), allow(), allow(leaf("subject.s", "exists"))]);
		const compiled = compilePolicy(warningsOnly, schema);
		expect(compiled.ok).toBe(true);
		expect(compiled.diagnostics.map((entry) => entry.code)).toEqual(["DUPLICATE_RULE"]);
		if (!compiled.ok) throw new Error("expected success");
		expect(compiled.policy.roles.member?.rules).toHaveLength(3);
		expect(canonicalPolicyJson(compiled.policy)).toBe(
			canonicalPolicyJson(definePolicy(warningsOnly as never)),
		);
	});

	test("the same rule in different roles is not a duplicate, and inherited rules are not re-analysed", () => {
		const input = {
			resources,
			roles: {
				viewer: { scope: "document", rules: [allow(leaf("subject.ghost", "exists"))] },
				editor: {
					scope: "document",
					inherits: ["viewer"],
					rules: [allow(leaf("subject.ghost", "exists"))],
				},
				admin: { scope: "document", inherits: ["editor"], rules: [] },
			},
		};
		const result = analyzePolicy(input, schema);
		expect(result.diagnostics.map((entry) => [entry.code, entry.pointer])).toEqual([
			["UNKNOWN_FACT", "/roles/editor/rules/0/where/fact"],
			["UNKNOWN_FACT", "/roles/viewer/rules/0/where/fact"],
		]);
	});

	test("roles are visited in UTF-16 code-unit order and rules in declaration order", () => {
		const ghost = (name: string) => allow(leaf(`subject.${name}`, "exists"));
		const input = {
			resources,
			roles: {
				zeta: { scope: "document", rules: [ghost("z0"), ghost("z1")] },
				beta: { scope: "document", rules: [ghost("b0")] },
				Alpha: { scope: "document", rules: [ghost("a0")] },
				"beta-2": { scope: "document", rules: [ghost("c0")] },
			},
		};
		const pointers = analyzePolicy(input, schema).diagnostics.map((entry) => entry.pointer);
		expect(pointers).toEqual([
			"/roles/Alpha/rules/0/where/fact",
			"/roles/beta/rules/0/where/fact",
			"/roles/beta-2/rules/0/where/fact",
			"/roles/zeta/rules/0/where/fact",
			"/roles/zeta/rules/1/where/fact",
		]);
	});

	test("field-restricted rules analyse their where exactly once", () => {
		const input = policyWith([
			{ ...allow(leaf("subject.ghost", "exists")), fields: ["title", "body.**"] },
		]);
		expect(analyzePolicy(input, schema).diagnostics.map((entry) => entry.pointer)).toEqual([
			"/roles/member/rules/0/where/fact",
		]);
	});

	test("output is deterministic and independent of role insertion order", () => {
		const rules = [
			allow(leaf("subject.ghost", "exists")),
			allow({ any: [leaf("subject.n", "lessThan", "a")] }),
		];
		const first = {
			resources,
			roles: {
				b: { scope: "document", rules },
				a: { scope: "document", rules },
			},
		};
		const second = {
			resources,
			roles: {
				a: { scope: "document", rules },
				b: { scope: "document", rules },
			},
		};
		const one = analyzePolicy(first, schema);
		expect(analyzePolicy(first, schema)).toEqual(one);
		expect(analyzePolicy(second, schema)).toEqual(one);
		expect(JSON.stringify(compilePolicy(second, schema))).toBe(
			JSON.stringify(compilePolicy(first, schema)),
		);
	});
});

describe("results", () => {
	test("diagnostics have the exact shape, fixed messages and never reveal literals", () => {
		const secret = "SECRET-literal-9431";
		const input = policyWith([
			allow({
				all: [
					leaf("subject.n", "startsWith", secret),
					leaf("subject.s", "contains", ""),
					leaf("subject.ghost", "equals", secret),
					leaf("subject.sn", "oneOf", [secret]),
					leaf("subject.sn", "lessThan", 12_345_678),
				],
			}),
		]);
		const result = analyzePolicy(input, schema);
		expect(result.ok).toBe(false);
		const messages = new Map<DiagnosticCode, string>();
		for (const entry of result.diagnostics) {
			expect(Object.keys(entry)).toEqual(["severity", "code", "pointer", "message"]);
			expect(entry.message.length).toBeLessThanOrEqual(160);
			expect(entry.message.length).toBeGreaterThan(0);
			const previous = messages.get(entry.code);
			if (previous !== undefined) expect(entry.message).toBe(previous);
			messages.set(entry.code, entry.message);
		}
		const text = JSON.stringify(result);
		for (const hidden of [secret, "12345678", "ghost"]) expect(text).not.toContain(hidden);
		expectDeepFrozen(result);
	});

	test("an invalid policy is one INVALID_POLICY without raw error text", () => {
		const invalid = [
			undefined,
			null,
			"policy",
			{},
			{ resources, roles: {} },
			policyWith([{ effect: "allow", permission: "document:delete" }]),
			policyWith([allow(leaf("subject.secret-path", "lessThan", true))]),
			policyWith([allow(leaf("subject.s", "equals", { fact: "nope" }))]),
			policyWith([allow(leaf("subject.s", "oneOf", []))]),
			new Proxy(policyWith([]), {
				ownKeys() {
					throw new Error("private trap text");
				},
			}),
		];
		for (const input of invalid) {
			const analysis = analyzePolicy(input, schema);
			expect(analysis.ok).toBe(false);
			expect(analysis.truncated).toBe(false);
			expect(analysis.diagnostics).toHaveLength(1);
			expect(analysis.diagnostics[0]).toMatchObject({
				severity: "error",
				code: "INVALID_POLICY",
				pointer: "",
				message: "The policy is invalid.",
			});
			const compiled = compilePolicy(input, schema);
			expect<unknown>(compiled).toEqual(analysis);
			expect("policy" in compiled).toBe(false);
			expectDeepFrozen(compiled);
		}
	});

	test("calls definePolicy once and never reads the caller's policy again", () => {
		let reads = 0;
		const input = policyWith([allow(leaf("subject.ghost", "exists"))]);
		const watched = new Proxy(input, {
			ownKeys(target) {
				reads++;
				return Reflect.ownKeys(target);
			},
		});
		analyzePolicy(watched, schema);
		expect(reads).toBe(1);
		reads = 0;
		const safe = policyWith([allow(leaf("subject.s", "exists"))]);
		const mutating = new Proxy(safe, {
			ownKeys(target) {
				reads++;
				return Reflect.ownKeys(target);
			},
		});
		const compiled = compilePolicy(mutating, schema);
		expect(reads).toBe(1);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) throw new Error("expected success");
		const before = canonicalPolicyJson(compiled.policy);
		(safe.roles.member as { rules: unknown[] }).rules = [allow(leaf("subject.ghost", "exists"))];
		expect(canonicalPolicyJson(compiled.policy)).toBe(before);
		expect(Object.isFrozen(compiled.policy)).toBe(true);
	});

	test("compile success returns definePolicy output with identical canonical JSON and version", () => {
		const input = { version: "2026-11-10", ...policyWith([allow(leaf("subject.s", "exists"))]) };
		const compiled = compilePolicy(input, schema);
		expect(compiled.ok).toBe(true);
		if (!compiled.ok) throw new Error("expected success");
		const defined = definePolicy(input as never) as RolebookPolicy;
		expect(compiled.policy).toEqual(defined);
		expect(compiled.policy.version).toBe("2026-11-10");
		expect(canonicalPolicyJson(compiled.policy)).toBe(canonicalPolicyJson(defined));
		expect(compiled.diagnostics).toEqual([]);
		expect(compiled.truncated).toBe(false);
		expectDeepFrozen(compiled);
		// A policy that is already defined is returned as is.
		const again = compilePolicy(defined, schema);
		expect(again.ok && again.policy).toBe(defined);
	});

	test("any error prevents output; warnings alone do not", () => {
		expect(
			compilePolicy(policyWith([allow(leaf("subject.n", "startsWith", "a"))]), schema),
		).toEqual({
			ok: false,
			diagnostics: [
				{
					severity: "error",
					code: "INCOMPATIBLE_OPERANDS",
					pointer: `${AT}/operator`,
					message: "No declared type of the fact is compatible with this operator and operand.",
				},
			],
			truncated: false,
		});
		const warned = compilePolicy(
			policyWith([allow(leaf("subject.sn", "startsWith", "a"))]),
			schema,
		);
		expect(warned.ok).toBe(true);
		expect(warned.diagnostics.map((entry) => entry.severity)).toEqual(["warning"]);
	});
});

describe("truncation", () => {
	const ghost = allow(leaf("subject.ghost", "exists"));

	test("records 128 diagnostics, marks truncation only when one was omitted", () => {
		const exact = analyzePolicy(
			policyWith(
				Array.from({ length: 128 }, (_, index) => allow(leaf(`subject.g${index}`, "exists"))),
			),
			schema,
		);
		expect(exact.diagnostics).toHaveLength(128);
		expect(exact.truncated).toBe(false);
		const over = analyzePolicy(
			policyWith(
				Array.from({ length: 129 }, (_, index) => allow(leaf(`subject.g${index}`, "exists"))),
			),
			schema,
		);
		expect(over.diagnostics).toHaveLength(128);
		expect(over.truncated).toBe(true);
		expect(over.diagnostics[127]?.pointer).toBe("/roles/member/rules/127/where/fact");
		expect(new TextEncoder().encode(JSON.stringify(over)).length).toBeLessThan(1024 * 1024);
		for (const entry of over.diagnostics) expect(entry.pointer.length).toBeLessThanOrEqual(2048);
	});

	test("an error hidden behind 128 warnings still fails the analysis and the compilation", () => {
		const input = policyWith([...Array.from({ length: 129 }, () => allow()), ghost]);
		const analysis = analyzePolicy(input, schema);
		expect(analysis.diagnostics).toHaveLength(128);
		expect(analysis.diagnostics.every((entry) => entry.severity === "warning")).toBe(true);
		expect(analysis.truncated).toBe(true);
		expect(analysis.ok).toBe(false);
		const compiled = compilePolicy(input, schema);
		expect(compiled.ok).toBe(false);
		expect("policy" in compiled).toBe(false);
	});

	test("warnings beyond the cap mark truncation without failing", () => {
		const input = policyWith(Array.from({ length: 140 }, () => allow()));
		const compiled = compilePolicy(input, schema);
		expect(compiled.ok).toBe(true);
		expect(compiled.diagnostics).toHaveLength(128);
		expect(compiled.truncated).toBe(true);
	});
});

describe("shared Core fixtures", () => {
	interface Suite {
		readonly policies: readonly { readonly id: string; readonly policy: unknown }[];
		readonly cases: readonly {
			readonly id: string;
			readonly policyId: string;
			readonly binding: Record<string, unknown>;
			readonly resource: {
				readonly ref: { type: string; id: string };
				readonly ancestors: { type: string; id: string }[];
				readonly attributes?: Record<string, unknown>;
			};
			readonly request: Record<string, unknown>;
		}[];
	}
	const suite = JSON.parse(
		readFileSync(
			join(import.meta.dir, "../packages/sharing-testkit/fixtures/core-decision-suite-v1.json"),
			"utf8",
		),
	) as Suite;

	/** The fact schema for the shared suite, declared once in the authoring fixtures. */
	const fixtureSchema = defineFactSchema(
		(
			JSON.parse(
				readFileSync(
					join(
						import.meta.dir,
						"../packages/sharing-testkit/fixtures/core-decision-suite-v1.authoring.json",
					),
					"utf8",
				),
			) as { readonly schema: unknown }
		).schema,
	);

	test("compiled policies are canonically identical and decide every case the same way", () => {
		expect(suite.cases.length).toBeGreaterThan(0);
		for (const entry of suite.policies) {
			const defined = definePolicy(entry.policy as never) as RolebookPolicy;
			const compiled = compilePolicy(entry.policy, fixtureSchema);
			expect(compiled.ok).toBe(true);
			if (!compiled.ok) throw new Error(entry.id);
			expect(canonicalPolicyJson(compiled.policy)).toBe(canonicalPolicyJson(defined));
			for (const fixture of suite.cases.filter((item) => item.policyId === entry.id)) {
				const resource = trustedResource(
					fixture.resource.ref,
					fixture.resource.ancestors,
					fixture.resource.attributes ?? {},
				);
				const request = { ...fixture.binding, ...fixture.request, resource } as never;
				expect(createAuthorizer(compiled.policy).check(request)).toEqual(
					createAuthorizer(defined).check(request),
				);
				expect(createAuthorizer(compiled.policy).explain(request)).toEqual(
					createAuthorizer(defined).explain(request),
				);
			}
		}
	});
});
