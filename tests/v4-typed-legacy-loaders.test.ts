import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as authoring from "../src/authoring";
import * as core from "../src/index";
import * as queryAnalysis from "../src/query-analysis";
import { compilePolicyV2 } from "../src/typed";
import module from "./authoring-module/module-v1.json";

const POLICY = "Invalid Rolebook policy: policy requires resources and roles";
const parse = (file: string) =>
	JSON.parse(readFileSync(join(import.meta.dir, "../verification/acceptance", file), "utf8"));
const typed = () => parse("vectors/enabled/input.json");

/** Documents a loader could mistake for its own, each without one trait of the envelope. */
function envelopes(): [string, Record<string, unknown>][] {
	const { format: _format, ...unnamed } = typed();
	const { schema: _schema, definitions: _definitions, ...bare } = typed();
	const invoice = parse("invoice.json");
	// The rules are valid 1.x rules, so nothing but the envelope can be refused.
	const { version: _version, ...plain } = {
		...typed(),
		roles: { a: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
	};
	return [
		["the typed envelope", typed()],
		["the invoice", invoice],
		["an envelope with a 1.x version label", { ...typed(), version: "2" }],
		["an envelope without its format", unnamed],
		["an envelope without schema and definitions", bare],
		["an envelope with 1.x rules and a 1.x version label", { ...plain, version: "2" }],
		["an envelope with 1.x rules and no version", plain],
	];
}

const subject = { type: "user", id: "u" };
const ref = { type: "doc", id: "d" };
const binding = {
	subject,
	assignments: [{ subject, role: "a", scope: { resource: ref, appliesTo: "self" } }],
	context: { enabled: true },
};
const resource = { ref, ancestors: [], attributes: {} };
const point = { ...binding, permission: "doc:read", resource };
const schema = authoring.defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "typed",
	facts: {},
});
const legacy = core.definePolicy({
	resources: { doc: { actions: ["read"] } },
	roles: { a: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read" }] } },
});

/** Every public 1.x function that takes a policy, and how it refuses one. */
type Load = (document: never) => unknown;
const THROWS: Record<string, Load> = {
	definePolicy: (document) => core.definePolicy(document),
	createAuthorizer: (document) => core.createAuthorizer(document),
	check: (document) => core.check(document, point as never),
	enforce: (document) => core.enforce(document, point as never),
	explain: (document) => core.explain(document, point as never),
	allowedScopes: (document) =>
		core.allowedScopes(document, {
			...binding,
			permission: "doc:read",
			scopeType: "doc",
		} as never),
	canonicalPolicyJson: (document) => core.canonicalPolicyJson(document),
	"diffPolicies from": (document) => core.diffPolicies(document, legacy as never),
	"diffPolicies to": (document) => core.diffPolicies(legacy as never, document),
	permittedFieldsOf: (document) =>
		core.permittedFieldsOf(document, { ...point, fields: ["a"] } as never),
	projectAllowedFields: (document) =>
		core.projectAllowedFields(document, { ...point, fields: ["a"], record: { a: 1 } } as never),
	analyzeListRelevance: (document) =>
		queryAnalysis.analyzeListRelevance(document, binding as never, "doc:read"),
};
const DIAGNOSES: Record<string, Load> = {
	compilePolicy: (document) => authoring.compilePolicy(document, schema),
	compileStrictPoint: (document) => authoring.compileStrictPoint(document, schema),
	analyzePolicy: (document) => authoring.analyzePolicy(document, schema),
	introspectAuthoring: (document) => authoring.introspectAuthoring(document, schema),
};

describe("the 1.x loaders and the typed envelope", () => {
	test("every exported function is either tried here or takes no policy", () => {
		const functions = [core, queryAnalysis, authoring].flatMap((entry) =>
			Object.entries(entry)
				.filter(([, value]) => typeof value === "function")
				.map(([name]) => name),
		);
		const tried = [...Object.keys(THROWS), ...Object.keys(DIAGNOSES)].map((name) =>
			name.replace(/ .*/, ""),
		);
		expect([...new Set([...tried, ...WITHOUT_POLICY])].sort()).toEqual(functions.sort());
	});

	for (const [title, document] of envelopes()) {
		test.each(Object.entries(THROWS))(`%s throws for ${title}`, (_name, load) => {
			expect(() => load(document as never)).toThrow(core.PolicyError);
		});
		test.each(Object.entries(DIAGNOSES))(`%s refuses ${title}`, (_name, load) => {
			const result = load(document as never) as { ok?: boolean; valid?: boolean };
			expect(result).toMatchObject({
				diagnostics: [{ code: "INVALID_POLICY", severity: "error" }],
			});
			expect(result).not.toHaveProperty("policy");
			expect(result).not.toHaveProperty("authorizer");
			expect(result.ok ?? result.valid ?? false).toBe(false);
		});
	}

	test("a refusal says nothing about the typed format", () => {
		expect(() => core.definePolicy(typed())).toThrow(POLICY);
	});

	test("a typed document is no fact schema", () => {
		for (const document of [typed(), typed().schema])
			expect(() => authoring.defineFactSchema(document)).toThrow(authoring.FactSchemaError);
	});

	test("a typed handle is no 1.x authorizer: its results are never read as decisions", () => {
		const compiled = compilePolicyV2(typed());
		if (!compiled.ok) throw new Error("refused");
		const { handle } = compiled;
		expect(handle.check(point as never)).toMatchObject({ decision: { allowed: true } });
		const request = { permission: "doc:read", resource, fields: ["a"], record: { a: 1 } };
		for (const [target, rest] of [
			[handle, binding],
			[handle.bind(binding as never), {}],
		] as const)
			expect(
				core.projectAllowedFields(target as never, { ...rest, ...request } as never),
			).toMatchObject({ valid: false, projected: undefined, allowed: [] });
	});
});

describe("the typed compiler and every other document", () => {
	const { resources, roles } = legacy;
	const derived = {
		format: "rolebook-derived",
		version: 1,
		definitions: {},
		policy: { resources, roles },
	};
	const others: [string, unknown][] = [
		["a raw 1.x policy", { resources, roles }],
		["a 1.x policy with a version label", { version: "2", resources, roles }],
		["a 1.x policy with the version number", { version: 2, resources, roles }],
		["a defined 1.x policy", legacy],
		["the canonical text of a 1.x policy", core.canonicalPolicyJson(legacy)],
		["the canonical 1.x document", JSON.parse(core.canonicalPolicyJson(legacy))],
		["a 1.x authorizer", core.createAuthorizer(legacy)],
		["a fact schema", schema],
		["a derived document", derived],
		["a derived document of version 2", { ...derived, version: 2 }],
		["a module", module.conversion.module],
		["a module of version 2", { ...module.conversion.module, version: 2 }],
		["a compiled typed program", { ...typed(), format: "rolebook-ir", version: 1 }],
		["version 1 of the typed format", { ...typed(), version: 1 }],
		["version 3 of the typed format", { ...typed(), version: 3 }],
		["the version as text", { ...typed(), version: "2" }],
	];
	test.each(others)("%s is refused by its header", (_title, document) => {
		const result = compilePolicyV2(document);
		expect(result).toMatchObject({ ok: false, truncated: false });
		expect(result).not.toHaveProperty("handle");
		const codes = result.ok ? [] : result.diagnostics.map(({ code }) => code);
		expect(codes).toEqual([
			document !== null && typeof document === "object" ? "INVALID_VERSION" : "INVALID_SHAPE",
		]);
	});

	test("a relabelled document is refused by its shape", () => {
		const relabel = (document: object) => ({ ...document, format: "rolebook-policy", version: 2 });
		for (const document of [{ resources, roles }, derived, module.conversion.module]) {
			const result = compilePolicyV2(relabel(document));
			expect(result.ok).toBe(false);
			if (!result.ok)
				expect(new Set(result.diagnostics.map(({ code }) => code))).toEqual(
					new Set(["INVALID_SHAPE"]),
				);
		}
	});
});

/** Exports that take no policy document. A new export must be added here or be tried above. */
const WITHOUT_POLICY = [
	"AuthorizationError",
	"FactSchemaError",
	"PolicyError",
	"canonicalValueJson",
	"createDecisionEvent",
	"defineFactSchema",
	"prepareAssignments",
	"snapshotDecisionEvent",
	"toEditorDiagnostics",
	"trustedResource",
	"validDecisionCode",
	"validateFacts",
];
