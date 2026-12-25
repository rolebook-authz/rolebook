import { describe, expect, test } from "bun:test";
import {
	type AuthoringFact,
	type AuthoringIntrospection,
	type AuthoringOperatorOption,
	analyzePolicy,
	defineFactSchema,
	type FactSchema,
	type FactType,
	introspectAuthoring,
	toEditorDiagnostics,
} from "../src/authoring";
import { definePolicy } from "../src/index";
import { effectiveFacts } from "../src/internal/authoring-introspector";

// Handwritten on purpose: never derive these from the introspector's output or its source list.
const VALUE_OPERATORS = [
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
];
const OPERATORS = ["exists", ...VALUE_OPERATORS];

const ANY_KIND = ["string", "number", "boolean", "null", "object", "array"];

/** `[operator, literal kinds, conditional kinds]`, in order; an operator not listed is not offered. */
type ExpectedOption = readonly [string, readonly string[], readonly string[]];
const EQUALITY: readonly ExpectedOption[] = [
	["exists", [], []],
	["equals", ANY_KIND, []],
	["notEquals", ANY_KIND, []],
	["oneOf", ["array"], []],
	["noneOf", ["array"], []],
];
const EXPECTED_OPTIONS: Readonly<Record<string, readonly ExpectedOption[]>> = {
	"subject.level": [
		...EQUALITY,
		["lessThan", ["number"], []],
		["lessThanOrEqual", ["number"], []],
		["greaterThan", ["number"], []],
		["greaterThanOrEqual", ["number"], []],
	],
	"resource.title": [
		...EQUALITY,
		["contains", ["string"], []],
		["sizeEquals", ["number"], []],
		["startsWith", ["string"], []],
		["endsWith", ["string"], []],
		["lessThan", ["string"], []],
		["lessThanOrEqual", ["string"], []],
		["greaterThan", ["string"], []],
		["greaterThanOrEqual", ["string"], []],
	],
	"subject.tags": [
		...EQUALITY,
		["contains", ANY_KIND, []],
		["containsAll", ["array"], []],
		["sizeEquals", ["number"], []],
	],
	"resource.meta": EQUALITY,
	"resource.flag": EQUALITY,
	"context.anything": [
		...EQUALITY,
		["contains", [], ANY_KIND],
		["containsAll", [], ["array"]],
		["sizeEquals", [], ["number"]],
		["startsWith", [], ["string"]],
		["endsWith", [], ["string"]],
		["lessThan", [], ["string", "number"]],
		["lessThanOrEqual", [], ["string", "number"]],
		["greaterThan", [], ["string", "number"]],
		["greaterThanOrEqual", [], ["string", "number"]],
	],
};

const schema = defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "editor",
	facts: {
		"subject.level": { types: ["number"], required: true },
		"subject.tags": { types: [{ array: "string" }] },
		"resource.title": { types: ["string"] },
		"resource.meta": { types: ["object"] },
		"resource.flag": { types: ["boolean", "null"] },
		"context.anything": { types: ["json"] },
	},
});

const policy = {
	version: "2026-12",
	resources: {
		workspace: { actions: ["read", "admin"] },
		folder: { actions: ["read", "write"], parent: "workspace", recursive: true },
		doc: { actions: ["read", "write", "delete"], parent: "folder" },
	},
	roles: {
		viewer: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "doc:read", fields: ["title", "body.*"] },
				{ effect: "allow", permission: "doc:read", fields: ["title"] },
				{ effect: "allow", permission: "folder:read" },
			],
		},
		editor: {
			scope: "workspace",
			inherits: ["viewer"],
			rules: [
				{
					effect: "allow",
					permission: "doc:*",
					where: { fact: "subject.level", operator: "greaterThan", value: 2 },
				},
				{ effect: "deny", permission: "doc:delete", fields: ["owner"] },
			],
		},
		filer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:write" }] },
	},
};

function deepFrozen(value: unknown, seen = new Set<object>()): boolean {
	if (value === null || typeof value !== "object") return true;
	if (seen.has(value)) return true;
	seen.add(value);
	if (!Object.isFrozen(value)) return false;
	return Object.values(value).every((child) => deepFrozen(child, seen));
}

const byOperator = (fact: AuthoringFact): Record<string, AuthoringOperatorOption> =>
	Object.fromEntries(fact.operators.map((option) => [option.operator, option]));

const factOf = (view: AuthoringIntrospection, path: string): AuthoringFact => {
	const fact = view.resources[0]?.facts.find((entry) => entry.path === path);
	if (fact === undefined) throw new Error(`no fact ${path}`);
	return fact;
};

describe("introspectAuthoring", () => {
	test("describes resources, actions, permissions, field patterns and roles", () => {
		const view = introspectAuthoring(policy, schema);
		expect(view.ok).toBe(true);
		expect(view.schemaId).toBe("editor");
		expect(view.policyVersion).toBe("2026-12");
		expect(view.diagnostics).toEqual([]);
		expect(view.truncated).toBe(false);
		expect(view.resources.map((resource) => resource.type)).toEqual(["doc", "folder", "workspace"]);
		const [doc, folder, workspace] = view.resources;
		expect(doc?.parent).toBe("folder");
		expect(doc?.recursive).toBe(false);
		expect(folder?.recursive).toBe(true);
		expect(workspace?.parent).toBeNull();
		expect(doc?.actions.map((action) => [action.name, action.permission])).toEqual([
			["read", "doc:read"],
			["write", "doc:write"],
			["delete", "doc:delete"],
		]);
		expect(doc?.permissions).toEqual(["doc:read", "doc:write", "doc:delete", "doc:*"]);
		expect(doc?.fieldPatterns).toEqual(["body.*", "owner", "title"]);
		expect(folder?.fieldPatterns).toEqual([]);
		expect(doc?.roles).toEqual([]);
		expect(folder?.roles).toEqual(["filer"]);
		expect(workspace?.roles).toEqual(["editor", "viewer"]);
		expect(view.roles).toEqual([
			{
				name: "editor",
				scope: "workspace",
				inherits: ["viewer"],
				permissions: ["doc:*", "doc:delete"],
			},
			{ name: "filer", scope: "folder", inherits: [], permissions: ["folder:write"] },
			{
				name: "viewer",
				scope: "workspace",
				inherits: [],
				permissions: ["doc:read", "folder:read"],
			},
		]);
	});

	test("lists the reserved identities and the schema's facts in sorted order", () => {
		const view = introspectAuthoring(policy, schema);
		const facts = view.resources[0]?.facts ?? [];
		expect(facts.map((fact) => [fact.path, fact.implicit, fact.required])).toEqual([
			["context.anything", false, false],
			["resource.flag", false, false],
			["resource.id", true, true],
			["resource.meta", false, false],
			["resource.title", false, false],
			["resource.type", true, true],
			["subject.id", true, true],
			["subject.level", false, true],
			["subject.tags", false, false],
			["subject.type", true, true],
		]);
		expect(factOf(view, "subject.tags").types).toEqual([{ array: "string" }]);
		// Every scope shares one frozen entry per fact.
		const doc = view.resources[0];
		expect(doc?.actions[0]?.facts[0]).toBe(doc?.facts[0] as AuthoringFact);
		expect(view.resources[1]?.facts[0]).toBe(doc?.facts[0] as AuthoringFact);
	});

	test("offers operators with the literal kinds analyzePolicy accepts", () => {
		const view = introspectAuthoring(policy, schema);
		const number = byOperator(factOf(view, "subject.level"));
		expect(number.exists).toEqual({
			operator: "exists",
			operand: "none",
			literalKinds: [],
			conditionalKinds: [],
		});
		expect(number.lessThan).toEqual({
			operator: "lessThan",
			operand: "value",
			literalKinds: ["number"],
			conditionalKinds: [],
		});
		expect(number.equals?.literalKinds).toEqual([
			"string",
			"number",
			"boolean",
			"null",
			"object",
			"array",
		]);
		expect(number.oneOf?.literalKinds).toEqual(["array"]);
		expect(number.startsWith).toBeUndefined();
		expect(number.contains).toBeUndefined();
		expect(number.sizeEquals).toBeUndefined();

		const title = byOperator(factOf(view, "resource.title"));
		expect(title.startsWith?.literalKinds).toEqual(["string"]);
		expect(title.contains?.literalKinds).toEqual(["string"]);
		expect(title.sizeEquals?.literalKinds).toEqual(["number"]);
		expect(title.containsAll).toBeUndefined();

		const tags = byOperator(factOf(view, "subject.tags"));
		expect(tags.containsAll?.literalKinds).toEqual(["array"]);
		expect(tags.contains?.literalKinds).toEqual([
			"string",
			"number",
			"boolean",
			"null",
			"object",
			"array",
		]);
		expect(tags.lessThan).toBeUndefined();

		const flag = byOperator(factOf(view, "resource.flag"));
		expect(Object.keys(flag)).toEqual(["exists", "equals", "notEquals", "oneOf", "noneOf"]);

		const meta = byOperator(factOf(view, "resource.meta"));
		expect(Object.keys(meta)).toEqual(["exists", "equals", "notEquals", "oneOf", "noneOf"]);

		// A `json` fact admits partial support: some declared kinds fall outside the domain.
		const json = byOperator(factOf(view, "context.anything"));
		expect(json.lessThan).toEqual({
			operator: "lessThan",
			operand: "value",
			literalKinds: [],
			conditionalKinds: ["string", "number"],
		});
		expect(json.startsWith?.conditionalKinds).toEqual(["string"]);
		expect(json.equals?.literalKinds.length).toBe(6);

		const identity = byOperator(factOf(view, "subject.id"));
		expect(identity.endsWith?.literalKinds).toEqual(["string"]);
	});

	test("offers every operator in presentation order", () => {
		const view = introspectAuthoring(policy, schema);
		const operators = factOf(view, "context.anything").operators.map((option) => option.operator);
		expect(operators as string[]).toEqual(OPERATORS);
	});

	test("offers no operator twice", () => {
		const view = introspectAuthoring(policy, schema);
		for (const fact of view.resources[0]?.facts ?? []) {
			const operators = fact.operators.map((option) => option.operator);
			const repeated = operators.filter((name, index) => operators.indexOf(name) !== index);
			expect([fact.path, repeated]).toEqual([fact.path, []]);
		}
	});

	test("offers each fact type exactly its operators and literal kinds", () => {
		const view = introspectAuthoring(policy, schema);
		for (const [path, expected] of Object.entries(EXPECTED_OPTIONS))
			expect([path, factOf(view, path).operators as readonly unknown[]]).toEqual([
				path,
				expected.map(([operator, literalKinds, conditionalKinds]) => ({
					operator,
					operand: operator === "exists" ? "none" : "value",
					literalKinds,
					conditionalKinds,
				})),
			]);
	});

	test("offers both inclusive comparisons on numbers and strings", () => {
		const view = introspectAuthoring(policy, schema);
		for (const operator of ["lessThanOrEqual", "greaterThanOrEqual"]) {
			expect(byOperator(factOf(view, "subject.level"))[operator]?.literalKinds).toEqual(["number"]);
			expect(byOperator(factOf(view, "resource.title"))[operator]?.literalKinds).toEqual([
				"string",
			]);
		}
	});

	test("every operator and literal kind matches analyzePolicy's verdict", () => {
		const literals: Record<string, unknown> = {
			string: "x",
			number: 1,
			boolean: true,
			null: null,
			object: { a: 1 },
			array: ["x"],
		};
		const view = introspectAuthoring(policy, schema);
		for (const fact of view.resources[0]?.facts ?? []) {
			const offered = byOperator(fact);
			for (const operator of VALUE_OPERATORS) {
				for (const [kind, value] of Object.entries(literals)) {
					const analysis = analyzePolicy(
						{
							resources: { doc: { actions: ["read"] } },
							roles: {
								r: {
									scope: "doc",
									rules: [
										{
											effect: "allow",
											permission: "doc:read",
											where: { fact: fact.path, operator, value },
										},
									],
								},
							},
						},
						schema,
					);
					const codes = analysis.diagnostics.map((entry) => entry.code);
					const option = offered[operator];
					if (option?.literalKinds.includes(kind as never)) expect(codes).toEqual([]);
					else if (option?.conditionalKinds.includes(kind as never))
						expect(codes).toEqual(["POSSIBLY_UNSUPPORTED_OPERANDS"]);
					// Core itself refuses some operator and literal pairings before analysis runs.
					else expect([["INCOMPATIBLE_OPERANDS"], ["INVALID_POLICY"]]).toContainEqual(codes);
				}
			}
		}
	});

	test("exists takes no comparison operand but accepts an optional boolean value", () => {
		for (const where of [
			{ fact: "subject.level", operator: "exists" },
			{ fact: "subject.level", operator: "exists", value: true },
			{ fact: "subject.level", operator: "exists", value: false },
		]) {
			const draft = {
				resources: { doc: { actions: ["read"] } },
				roles: { r: { scope: "doc", rules: [{ effect: "allow", permission: "doc:read", where }] } },
			};
			const view = introspectAuthoring(draft, schema);
			expect(view.ok).toBe(true);
			expect(view.diagnostics).toEqual([]);
			expect(byOperator(factOf(view, "subject.level")).exists?.operand).toBe("none");
		}
	});

	test("carries analyzePolicy's diagnostics for toEditorDiagnostics", () => {
		const draft = {
			resources: { doc: { actions: ["read"] } },
			roles: {
				member: {
					scope: "doc",
					rules: [
						{
							effect: "allow",
							permission: "doc:read",
							where: { fact: "subject.missing", operator: "exists" },
						},
						{
							effect: "allow",
							permission: "doc:read",
							where: { fact: "subject.level", operator: "startsWith", value: "a" },
						},
					],
				},
			},
		};
		const view = introspectAuthoring(draft, schema);
		const analysis = analyzePolicy(draft, schema);
		expect(view.ok).toBe(false);
		expect(view.policyVersion).toBeNull();
		expect(view.diagnostics).toEqual(analysis.diagnostics);
		expect(view.truncated).toBe(analysis.truncated);
		expect(view.resources.map((resource) => resource.type)).toEqual(["doc"]);
		expect(toEditorDiagnostics(view.diagnostics).map((entry) => entry.code)).toEqual([
			"UNKNOWN_FACT",
			"INCOMPATIBLE_OPERANDS",
		]);
	});

	test("is deeply frozen and deterministic", () => {
		const first = introspectAuthoring(policy, schema);
		const second = introspectAuthoring(definePolicy(policy as never), schema);
		expect(deepFrozen(first)).toBe(true);
		expect(JSON.stringify(second)).toBe(JSON.stringify(first));
		expect(Object.getPrototypeOf(first)).toBe(Object.prototype);
	});

	test("fails closed on an invalid schema or policy without throwing", () => {
		const forged = JSON.parse(JSON.stringify(schema)) as FactSchema;
		for (const value of [forged, null, undefined, 1, "schema", new Proxy({}, {})]) {
			const view = introspectAuthoring(policy, value as FactSchema);
			expect(view).toEqual({
				ok: false,
				schemaId: null,
				policyVersion: null,
				resources: [],
				roles: [],
				diagnostics: [
					{
						severity: "error",
						code: "INVALID_SCHEMA",
						pointer: "",
						message: "The fact schema is invalid.",
					},
				],
				truncated: false,
			});
			expect(deepFrozen(view)).toBe(true);
		}
		const hostile = new Proxy(
			{},
			{
				get() {
					throw new Error("trap");
				},
				ownKeys() {
					throw new Error("trap");
				},
			},
		);
		for (const value of [hostile, null, { resources: {}, roles: {}, extra: 1 }, "policy"]) {
			const view = introspectAuthoring(value, schema);
			expect(view.ok).toBe(false);
			expect(view.schemaId).toBe("editor");
			expect(view.resources).toEqual([]);
			expect(view.roles).toEqual([]);
			expect(view.diagnostics.map((entry) => entry.code)).toEqual(["INVALID_POLICY"]);
			expect(deepFrozen(view)).toBe(true);
		}
	});

	test("prototype-named resources, roles and facts stay ordinary data", () => {
		const prototypeSchema = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "proto",
			facts: { "subject.toString": { types: ["string"] } },
		});
		const view = introspectAuthoring(
			{
				resources: { toString: { actions: ["valueOf"] } },
				roles: { hasOwnProperty: { scope: "toString", rules: [] } },
			},
			prototypeSchema,
		);
		expect(view.ok).toBe(true);
		expect(view.resources[0]?.type).toBe("toString");
		expect(view.resources[0]?.permissions).toEqual(["toString:valueOf", "toString:*"]);
		expect(view.resources[0]?.roles).toEqual(["hasOwnProperty"]);
		expect(view.roles[0]?.permissions).toEqual([]);
		expect(view.resources[0]?.facts.map((fact) => fact.path)).toContain("subject.toString");
	});
	test("resolves resource-scoped and action-scoped facts and refined scalar types", () => {
		const scopedSchema = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "scoped-editor",
			facts: {
				"subject.clearance": { types: ["integer"], required: true },
			},
			resources: {
				invoice: {
					facts: {
						"resource.dueDate": { types: ["iso-date"], required: true },
					},
					actions: {
						approve: {
							"context.approvalLimit": { types: ["integer"] },
						},
					},
				},
			},
		});
		const scopedPolicy = {
			resources: {
				invoice: { actions: ["read", "approve"] },
				doc: { actions: ["read"] },
			},
			roles: {
				approver: {
					scope: "invoice",
					rules: [
						{
							effect: "allow",
							permission: "invoice:approve",
							where: {
								all: [
									{ fact: "resource.dueDate", operator: "lessThanOrEqual", value: "2026-12-31" },
									{ fact: "context.approvalLimit", operator: "greaterThanOrEqual", value: 100 },
								],
							},
						},
					],
				},
			},
		};
		const view = introspectAuthoring(scopedPolicy, scopedSchema);
		expect(view.ok).toBe(true);
		expect(view.diagnostics).toEqual([]);
		const doc = view.resources.find((resource) => resource.type === "doc");
		const invoice = view.resources.find((resource) => resource.type === "invoice");
		expect(doc?.facts.map((fact) => fact.path)).not.toContain("resource.dueDate");
		expect(invoice?.facts.map((fact) => fact.path)).toContain("resource.dueDate");
		expect(invoice?.facts.map((fact) => fact.path)).not.toContain("context.approvalLimit");
		const read = invoice?.actions.find((action) => action.name === "read");
		const approve = invoice?.actions.find((action) => action.name === "approve");
		expect(read?.facts.map((fact) => fact.path)).not.toContain("context.approvalLimit");
		expect(approve?.facts.map((fact) => fact.path)).toContain("context.approvalLimit");
		expect([...effectiveFacts(scopedSchema, "invoice", "*").keys()]).not.toContain(
			"context.approvalLimit",
		);
		const dueDate = invoice?.facts.find((fact) => fact.path === "resource.dueDate");
		expect(dueDate?.types).toEqual(["iso-date"]);
		expect(byOperator(dueDate as AuthoringFact).lessThan?.literalKinds).toEqual(["string"]);
		expect(byOperator(dueDate as AuthoringFact).startsWith?.literalKinds).toEqual(["string"]);
		const limit = approve?.facts.find((fact) => fact.path === "context.approvalLimit");
		expect(limit?.types).toEqual(["integer"]);
		expect(byOperator(limit as AuthoringFact).greaterThan?.literalKinds).toEqual(["number"]);
		expect(byOperator(limit as AuthoringFact).startsWith).toBeUndefined();
	});
});

describe("effectiveFacts", () => {
	test("returns the same global facts for every resource type and action", () => {
		const forDoc = [...effectiveFacts(schema, "doc")];
		expect([...effectiveFacts(schema, "doc", "read")]).toEqual(forDoc);
		expect([...effectiveFacts(schema, "folder", "*")]).toEqual(forDoc);
		expect(forDoc.map(([path]) => path)).toEqual([
			"context.anything",
			"resource.flag",
			"resource.id",
			"resource.meta",
			"resource.title",
			"resource.type",
			"subject.id",
			"subject.level",
			"subject.tags",
			"subject.type",
		]);
		expect(forDoc.find(([path]) => path === "subject.id")?.[1]).toEqual({
			types: ["string"] as FactType[],
			required: true,
		});
	});
});
