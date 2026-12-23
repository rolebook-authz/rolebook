import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import {
	analyzePolicy,
	compilePolicy as compileAuthoringPolicy,
	compileStrictPoint,
	defineFactSchema,
	type FactDeclaration,
	type FactSchema,
	type FactType,
} from "../src/authoring";
import { type AuthorizationRequest, createAuthorizer, type PolicyCondition } from "../src/index";
import { type CompiledPolicy, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime.js";
import {
	compileStrictPolicy,
	createStrictPointAuthorizer,
	type StrictCompile,
	type StrictFactValidator,
} from "../src/internal/strict-policy.js";

type Facts = Record<string, FactDeclaration>;

const subject = { type: "person", id: "s" };
const ref = { type: "doc", id: "d" };
const assignments = [{ subject, role: "reader", scope: { resource: ref, appliesTo: "self" } }];

function schemaOf(facts: Facts, resources?: Record<string, unknown>): FactSchema {
	return defineFactSchema({
		format: "rolebook-fact-schema",
		version: 1,
		id: "strict",
		facts,
		...(resources ? { resources } : {}),
	});
}

function policyOf(...rules: unknown[]) {
	return {
		version: "1",
		resources: { doc: { actions: ["read", "publish"] } },
		roles: { reader: { scope: "doc", rules } },
	};
}

const allow = { effect: "allow", permission: "doc:read" };

function requestOf(
	attributes: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
): AuthorizationRequest {
	return {
		subject,
		assignments,
		permission: "doc:read",
		resource: { ref, ancestors: [], attributes },
		...extra,
	} as unknown as AuthorizationRequest;
}

function compiled(result: StrictCompile): Extract<StrictCompile, { ok: true }> {
	if (!result.ok) throw new Error(`expected success: ${JSON.stringify(result.diagnostics)}`);
	return result;
}

const findings = (result: StrictCompile) =>
	result.diagnostics.map((entry) => [entry.code, entry.pointer]);

const OPERATOR = "/roles/reader/rules/0/where/operator";

/** Compile one condition on `resource.left`, with `resource.right` available as an operand. */
function leaf(
	left: readonly FactType[],
	operator: string,
	value: unknown,
	right: readonly FactType[] = ["json"],
): StrictCompile {
	return compileStrictPolicy(
		policyOf({ ...allow, where: { fact: "resource.left", operator, value } }),
		schemaOf({ "resource.left": { types: left }, "resource.right": { types: right } }),
	);
}

/** Every strict error found, ignoring the ordinary warnings that may precede it. */
const strictErrors = (result: StrictCompile) =>
	findings(result).filter(([code]) => code === "INCOMPATIBLE_OPERANDS");

function expectFrozen(value: object, keys: readonly string[]): void {
	expect(Object.isFrozen(value)).toBe(true);
	expect(Reflect.ownKeys(value)).toEqual([...keys]);
	for (const key of [...keys, "added"])
		expect(() => {
			(value as Record<string, unknown>)[key] = "changed";
		}).toThrow(TypeError);
	expect(() => {
		delete (value as Record<string, unknown>)[keys[0] as string];
	}).toThrow(TypeError);
	expect(Reflect.ownKeys(value)).toEqual([...keys]);
}

const ALL_CASES = { baseline: 75, expectedCore: 45, expectedRefusal: 30, strictExecuted: 75 };

async function strictCases() {
	const runner = (await import(join(import.meta.dir, "rolebook-baseline/strict-cases.mjs"))) as {
		checkCases(compile: unknown): Record<string, number>;
	};
	return runner.checkCases;
}

describe("baseline strict cases", () => {
	test("the built strict compiler agrees with all 75 cases", async () => {
		// GF defines its schemas with the built module, so the compiler must be the built one too.
		const { compileStrictPolicy: built } = await import("../dist/internal/strict-policy.js");
		expect((await strictCases())(built)).toEqual(ALL_CASES);
	});

	test("the built public entry agrees with all 75 cases, by file and by package name", async () => {
		const checkCases = await strictCases();
		const byFile = await import("../dist/authoring.js");
		const byName = await import("@rolebook/core/authoring");
		expect(checkCases(byFile.compileStrictPoint)).toEqual(ALL_CASES);
		expect(checkCases(byName.compileStrictPoint)).toEqual(ALL_CASES);
	});

	test("only ./authoring exports and loads the strict compiler, and no entry declares its internals", async () => {
		const dist = join(import.meta.dir, "../dist");
		const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")) as {
			exports: Record<string, { types: string; import: string }>;
		};
		const closure = (entry: string) => {
			const seen = new Set<string>();
			const visit = (file: string): void => {
				if (seen.has(file)) return;
				seen.add(file);
				const source = readFileSync(file, "utf8");
				for (const match of source.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/g)) {
					const target = normalize(join(dirname(file), match[1] as string));
					visit(entry.endsWith(".d.ts") ? target.replace(/\.js$/, ".d.ts") : target);
				}
			};
			visit(join(dist, entry));
			return [...seen].map((file) => relative(dist, file));
		};
		const forbidden =
			/compileStrictPoint|compileStrictPolicy|createStrictPointAuthorizer|StrictPoint|StrictCompile|StrictFactValidator|StrictRefusal|strict-policy|FACTS_INVALID/;
		const internalHook = /evaluateOneShotPoint|CapturedPointRequest/;
		// What `./authoring` may not declare either. Its public strict types repeat the internal shapes.
		const internalNames =
			/compileStrictPolicy|createStrictPointAuthorizer|StrictCompile|StrictFactValidator|StrictRefusal|strict-policy/;
		const strictModule = join("internal", "strict-policy.js");
		expect(Object.keys(pkg.exports)).toContain("./authoring");
		for (const [subpath, entry] of Object.entries(pkg.exports)) {
			const isAuthoring = subpath === "./authoring";
			// The typed entry refuses invalid facts under the same code, and shares nothing else.
			const allowed = (source: string) =>
				subpath === "./typed" ? source.replaceAll("FACTS_INVALID", "") : source;
			const dtsEntry = entry.types.replace(/^\.\/dist\//, "");
			const jsEntry = entry.import.replace(/^\.\/dist\//, "");
			const dtsFiles = closure(dtsEntry);
			expect(dtsFiles.length, subpath).toBeGreaterThan(0);
			for (const file of dtsFiles) {
				const source = readFileSync(join(dist, file), "utf8");
				expect(allowed(source), `${subpath} -> ${file}`).not.toMatch(
					isAuthoring ? internalNames : forbidden,
				);
				expect(source, `${subpath} -> ${file}`).not.toMatch(internalHook);
			}
			const jsFiles = closure(jsEntry);
			expect(jsFiles.length, subpath).toBeGreaterThan(0);
			expect(
				jsFiles.filter((file) => file.includes("strict-policy")),
				subpath,
			).toEqual(isAuthoring ? [strictModule] : []);
			if (!isAuthoring)
				for (const file of jsFiles)
					expect(
						allowed(readFileSync(join(dist, file), "utf8")),
						`${subpath} -> ${file}`,
					).not.toMatch(forbidden);
		}
		const declared = readFileSync(join(dist, "authoring.d.ts"), "utf8");
		for (const name of ["StrictPointResult", "StrictPointAuthorizer", "CompileStrictPointResult"])
			expect(declared).toMatch(new RegExp(`export (?:type|interface) ${name}\\b`));
		expect(
			Object.keys(await import("../dist/authoring.js")).filter((name) =>
				/strict|OneShot|Captured/i.test(name),
			),
		).toEqual(["compileStrictPoint"]);
		expect(readFileSync(join(dist, "internal/strict-policy.d.ts"), "utf8")).not.toMatch(
			/from "\.\/runtime\.js"|CapturedPointRequest|evaluateOneShotPoint/,
		);
		// The typed hook is internal too, and the typed declarations stand on the public types alone.
		expect(readFileSync(join(dist, "internal/runtime.js"), "utf8")).toContain("bindTyped");
		expect(readFileSync(join(dist, "internal/runtime.d.ts"), "utf8")).not.toMatch(
			/bindTyped|TypedCondition|TypedCompiledRule/,
		);
		const typed = closure("typed.d.ts");
		expect(typed).toContain("types.d.ts");
		expect(typed.filter((file) => file.startsWith("internal"))).toEqual([]);
	});
});

describe("disjoint operands", () => {
	const rejects = [[["INCOMPATIBLE_OPERANDS", OPERATOR]], false] as const;
	const accepts = [[], true] as const;
	const strings: FactType = { array: "string" };

	test.each<[string, readonly FactType[], unknown, readonly [readonly unknown[], boolean]]>([
		["string and 17", ["string"], 17, rejects],
		["string or number and 17", ["string", "number"], 17, accepts],
		["integer and 2", ["integer"], 2, accepts],
		["integer and 1.5", ["integer"], 1.5, rejects],
		["integer and a string", ["integer"], "2", rejects],
		["integer or string and 1.5", ["integer", "string"], 1.5, rejects],
		["number and 1.5", ["number"], 1.5, accepts],
		["iso-date and a date", ["iso-date"], "2026-02-28", accepts],
		["iso-date and an impossible date", ["iso-date"], "2026-02-30", rejects],
		["iso-date and a non-date string", ["iso-date"], "blocked", rejects],
		["iso-date and a number", ["iso-date"], 20260228, rejects],
		["boolean and true", ["boolean"], true, accepts],
		["boolean and null", ["boolean"], null, rejects],
		["null and null", ["null"], null, accepts],
		["null and an empty string", ["null"], "", rejects],
		["nullable string and null", ["string", "null"], null, accepts],
		["object and an object", ["object"], { a: 1 }, accepts],
		["object and null", ["object"], null, rejects],
		["object and an array", ["object"], [], rejects],
		["object and a string", ["object"], "a", rejects],
		["string and an object", ["string"], { a: 1 }, rejects],
		["array of string and an empty array", [strings], [], accepts],
		["array of string and one string", [strings], ["a"], accepts],
		["array of string and one number", [strings], [1], rejects],
		["array of string and a mixed array", [strings], ["a", 1], rejects],
		["array of string and a string", [strings], "a", rejects],
		["array of json and a mixed array", [{ array: "json" }], ["a", 1, null], accepts],
		["array of integer and a fraction", [{ array: "integer" }], [1, 1.5], rejects],
		["string and an array of strings", ["string"], ["a"], rejects],
		["json and an array", ["json"], [1], accepts],
		["json and null", ["json"], null, accepts],
	])("equals and notEquals compare %s", (_name, left, value, [errors, ok]) => {
		for (const operator of ["equals", "notEquals"]) {
			const result = leaf(left, operator, value);
			expect(strictErrors(result)).toEqual(errors as never);
			expect(result.ok).toBe(ok);
		}
	});

	test.each<
		[string, readonly FactType[], readonly unknown[], readonly [readonly unknown[], boolean]]
	>([
		["only numbers on string", ["string"], [1, 2], rejects],
		["one matching element", ["string"], [1, "blocked"], accepts],
		["a number on string or number", ["string", "number"], [17], accepts],
		["only fractions on integer", ["integer"], [1.5, 2.5], rejects],
		["array elements on an array", [strings], [["a"], 1], accepts],
		["scalar elements on an array", [strings], ["a", "b"], rejects],
		["an empty array element on an array", [strings], [[]], accepts],
	])("oneOf and noneOf compare %s", (_name, left, value, [errors, ok]) => {
		for (const operator of ["oneOf", "noneOf"]) {
			const result = leaf(left, operator, value);
			expect(strictErrors(result)).toEqual(errors as never);
			expect(result.ok).toBe(ok);
		}
	});

	test("an empty membership list keeps only Core's rejection", () => {
		for (const operator of ["oneOf", "noneOf"])
			expect(findings(leaf(["string"], operator, []))).toEqual([["INVALID_POLICY", ""]]);
	});

	test.each<[readonly FactType[], readonly FactType[], boolean]>([
		[["string"], ["string"], true],
		[["string"], ["number"], false],
		[["integer"], ["number"], true],
		[["number"], ["integer"], true],
		[["integer"], ["integer"], true],
		[["iso-date"], ["string"], true],
		[["integer"], ["iso-date"], false],
		[["integer"], ["string"], false],
		[["null"], ["string", "number"], false],
		[["null"], ["string", "null"], true],
		[["string", "number"], ["boolean", "integer"], true],
		[["string", "number"], ["boolean", "null"], false],
		[["object"], ["object"], true],
		[["object"], [strings], false],
		[[strings], ["string"], false],
		[[strings], [{ array: "number" }], true],
		[["json"], ["null"], true],
		[[strings], ["json"], true],
	])("fact operands declared %j and %j overlap: %p", (left, right, overlaps) => {
		for (const operator of ["equals", "notEquals"]) {
			const result = leaf(left, operator, { fact: "resource.right" }, right);
			expect(findings(result)).toEqual(overlaps ? [] : [["INCOMPATIBLE_OPERANDS", OPERATOR]]);
			expect(result.ok).toBe(overlaps);
		}
	});

	test("a membership list read from a fact keeps exactly the ordinary diagnostics", () => {
		for (const operator of ["oneOf", "noneOf"] as const) {
			for (const right of [["string"], [{ array: "number" }]] as FactType[][]) {
				const schema = schemaOf({
					"resource.left": { types: ["string"] },
					"resource.right": { types: right },
				});
				const policy = policyOf({
					...allow,
					where: { fact: "resource.left", operator, value: { fact: "resource.right" } },
				});
				const ordinary = analyzePolicy(policy, schema);
				expect(ordinary.diagnostics).toHaveLength(1);
				const { ok, diagnostics } = compileStrictPolicy(policy, schema);
				expect({ ok, diagnostics }).toEqual({ ok: ordinary.ok, diagnostics: ordinary.diagnostics });
			}
		}
	});

	test("other operators add nothing", () => {
		expect(leaf(["string"], "contains", 17).diagnostics).toEqual(
			analyzePolicy(
				policyOf({
					...allow,
					where: { fact: "resource.left", operator: "contains", value: 17 },
				}),
				schemaOf({ "resource.left": { types: ["string"] } }),
			).diagnostics,
		);
		const exists = policyOf({ ...allow, where: { fact: "resource.left", operator: "exists" } });
		expect(
			compileStrictPolicy(exists, schemaOf({ "resource.left": { types: ["string"] } })),
		).toMatchObject({ ok: true, diagnostics: [] });
	});

	test("an undeclared operand keeps only its ordinary diagnostic", () => {
		const schema = schemaOf({ "resource.left": { types: ["string"] } });
		const at = "/roles/reader/rules/0/where";
		for (const [where, pointer] of [
			[{ fact: "resource.gone", operator: "equals", value: 17 }, `${at}/fact`],
			[
				{ fact: "resource.left", operator: "equals", value: { fact: "resource.gone" } },
				`${at}/value/fact`,
			],
		] as const)
			expect(findings(compileStrictPolicy(policyOf({ ...allow, where }), schema))).toEqual([
				["UNKNOWN_FACT", pointer],
			]);
	});

	test("a reserved identity is a string", () => {
		for (const [value, ok] of [
			[17, false],
			["person", true],
		] as const)
			expect(
				compileStrictPolicy(
					policyOf({ ...allow, where: { fact: "subject.type", operator: "equals", value } }),
					schemaOf({}),
				).ok,
			).toBe(ok);
	});

	test("a rule is judged against its own permission's facts, and a wildcard against the resource's", () => {
		const schema = schemaOf(
			{},
			{
				doc: {
					facts: { "resource.kind": { types: ["string"] } },
					actions: {
						read: { "resource.level": { types: ["string"] } },
						publish: { "resource.level": { types: ["number"] } },
					},
				},
			},
		);
		const level = { fact: "resource.level", operator: "equals", value: 1 };
		const kind = { fact: "resource.kind", operator: "equals", value: 1 };
		expect(
			findings(
				compileStrictPolicy(
					policyOf(
						{ ...allow, where: level },
						{ effect: "allow", permission: "doc:publish", where: level },
						{ effect: "allow", permission: "doc:*", where: level },
						{ effect: "allow", permission: "doc:*", where: kind },
					),
					schema,
				),
			),
		).toEqual([
			["UNKNOWN_FACT", "/roles/reader/rules/2/where/fact"],
			["INCOMPATIBLE_OPERANDS", "/roles/reader/rules/0/where/operator"],
			["INCOMPATIBLE_OPERANDS", "/roles/reader/rules/3/where/operator"],
		]);
	});

	test("errors follow the ordinary diagnostics by role, rule and depth-first position", () => {
		const bad = { fact: "resource.left", operator: "equals", value: 17 } as PolicyCondition;
		const good = { fact: "resource.left", operator: "equals", value: "a" } as PolicyCondition;
		const where = {
			all: [good, { any: [bad, { not: bad }] }, { none: [good, bad] }, bad],
		} as PolicyCondition;
		const policy = {
			resources: { doc: { actions: ["read"] } },
			roles: {
				zeta: { scope: "doc", rules: [{ ...allow, where: bad }] },
				alpha: { scope: "doc", rules: [allow, allow, { ...allow, where }] },
			},
		};
		const schema = schemaOf({ "resource.left": { types: ["string"] } });
		const result = compileStrictPolicy(policy, schema);
		const at = "/roles/alpha/rules/2/where/all";
		expect(findings(result)).toEqual([
			["DUPLICATE_RULE", "/roles/alpha/rules/1"],
			["INCOMPATIBLE_OPERANDS", `${at}/1/any/0/operator`],
			["INCOMPATIBLE_OPERANDS", `${at}/1/any/1/not/operator`],
			["INCOMPATIBLE_OPERANDS", `${at}/2/none/1/operator`],
			["INCOMPATIBLE_OPERANDS", `${at}/3/operator`],
			["INCOMPATIBLE_OPERANDS", "/roles/zeta/rules/0/where/operator"],
		]);
		expect(result.ok).toBe(false);
		// The ordinary compiler still accepts it, with only its warning.
		expect(compileAuthoringPolicy(policy, schema)).toMatchObject({
			ok: true,
			diagnostics: [{ code: "DUPLICATE_RULE" }],
		});
	});

	test("warnings and errors share the 128 cap, and an omitted error still fails", () => {
		const schema = schemaOf({ "resource.left": { types: ["string"] } });
		const repeated = (count: number) => Array.from({ length: count }, () => allow);
		const bad = { ...allow, where: { fact: "resource.left", operator: "equals", value: 17 } };
		const unknown = { ...allow, where: { fact: "resource.gone", operator: "exists" } };
		const summary = (...rules: unknown[]) => {
			const { ok, diagnostics, truncated } = compileStrictPolicy(policyOf(...rules), schema);
			return [ok, diagnostics.length, diagnostics.at(-1)?.code, truncated];
		};
		expect(summary(...repeated(128), bad)).toEqual([false, 128, "INCOMPATIBLE_OPERANDS", false]);
		expect(summary(...repeated(129))).toEqual([true, 128, "DUPLICATE_RULE", false]);
		expect(summary(...repeated(129), bad)).toEqual([false, 128, "DUPLICATE_RULE", true]);
		expect(summary(...repeated(130))).toEqual([true, 128, "DUPLICATE_RULE", true]);
		expect(summary(...repeated(129), unknown)).toEqual([false, 128, "DUPLICATE_RULE", true]);
	});
});

describe("compile results", () => {
	const schema = schemaOf({ "resource.left": { types: ["string"] } });

	test("only a schema handle and a valid policy compile", () => {
		for (const other of [undefined, null, {}, structuredClone(schema)])
			expect(findings(compileStrictPolicy(policyOf(allow), other as never))).toEqual([
				["INVALID_SCHEMA", ""],
			]);
		expect(findings(compileStrictPolicy({}, schema))).toEqual([["INVALID_POLICY", ""]]);
	});

	test("a schema handle belongs to the copy of the module that defined it", async () => {
		const built = await import("../dist/authoring.js");
		const builtSchema = built.defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "strict",
			facts: { "resource.left": { types: ["string"] } },
		});
		expect(builtSchema).toEqual(schema);
		const mismatched = [
			built.compileStrictPoint(policyOf(allow), schema),
			compileStrictPoint(policyOf(allow), builtSchema),
		];
		for (const result of mismatched) {
			expect(findings(result)).toEqual([["INVALID_SCHEMA", ""]]);
			expectFrozen(result, ["ok", "diagnostics", "truncated"]);
		}
		expect(built.compileStrictPoint(policyOf(allow), builtSchema).ok).toBe(true);
		expect(compileStrictPoint(policyOf(allow), schema).ok).toBe(true);
	});

	test.each<[string, unknown]>([
		[
			"typed v2",
			{
				format: "rolebook-policy",
				version: 2,
				schema: { subject: {}, context: {}, resources: { doc: {} } },
				definitions: {},
				resources: { doc: { actions: ["read"] } },
				roles: { reader: { scope: "doc", rules: [allow] } },
			},
		],
		[
			"derived",
			{ format: "rolebook-derived", version: 1, definitions: {}, policy: policyOf(allow) },
		],
		[
			"module",
			{
				format: "rolebook-module",
				version: 1,
				conditions: {},
				permissionSets: {},
				policy: policyOf(allow),
			},
		],
	])("a %s envelope is not an ordinary policy", (_name, envelope) => {
		const result = compileStrictPoint(envelope, schema);
		expect(findings(result)).toEqual([["INVALID_POLICY", ""]]);
		expect(result.ok).toBe(false);
		expect(result).not.toHaveProperty("authorizer");
	});

	test("both variants and the facade are frozen and hold exactly their keys", () => {
		const success = compiled(compileStrictPolicy(policyOf(allow, allow), schema));
		expectFrozen(success, ["ok", "authorizer", "diagnostics", "truncated"]);
		expectFrozen(success.authorizer, ["check"]);
		expect(success.authorizer.check(requestOf())).toMatchObject({ kind: "decision" });
		expect(success.diagnostics).toHaveLength(1);
		for (const failure of [
			leaf(["string"], "equals", 17),
			compileStrictPolicy({}, schema),
			compileStrictPolicy(policyOf(allow), {} as never),
		]) {
			expectFrozen(failure, ["ok", "diagnostics", "truncated"]);
			expect(failure.ok).toBe(false);
			expect(Object.isFrozen(failure.diagnostics)).toBe(true);
			expect(failure.diagnostics.every((entry) => Object.isFrozen(entry))).toBe(true);
		}
		expect(Object.isFrozen(success.diagnostics)).toBe(true);
	});

	test("each compile binds its own schema, and no facade is cached", () => {
		const policy = policyOf(allow);
		const strict = compiled(compileStrictPolicy(policy, schema));
		const required = compiled(
			compileStrictPolicy(
				policy,
				schemaOf({ "resource.left": { types: ["string"], required: true } }),
			),
		);
		expect(compiled(compileStrictPolicy(policy, schema)).authorizer).not.toBe(strict.authorizer);
		expect(strict.authorizer.check(requestOf()).kind).toBe("decision");
		expect(required.authorizer.check(requestOf()).kind).toBe("refused");
	});

	test("caller mutation after compile changes nothing", () => {
		const facts: Facts = { "resource.left": { types: ["string"], required: true } };
		const rules: unknown[] = [allow];
		const policy = policyOf();
		policy.roles.reader.rules = rules;
		const { authorizer } = compiled(compileStrictPolicy(policy, schemaOf(facts)));
		rules.length = 0;
		policy.resources.doc.actions.length = 0;
		delete facts["resource.left"];
		expect(authorizer.check(requestOf({ left: "a" }))).toMatchObject({
			decision: { code: "ALLOWED" },
		});
		expect(authorizer.check(requestOf())).toEqual({ kind: "refused", code: "FACTS_INVALID" });
	});
});

describe("fact validation", () => {
	const refused = { kind: "refused", code: "FACTS_INVALID" };

	function strictCheck(facts: Facts, request: AuthorizationRequest, ...rules: unknown[]) {
		const policy = policyOf(...(rules.length === 0 ? [allow] : rules));
		const point = compiled(compileStrictPolicy(policy, schemaOf(facts))).authorizer.check(request);
		if (point.kind === "decision")
			expect(point.decision).toEqual(createAuthorizer(policy as never).check(request as never));
		return point;
	}

	test("an unused fact is validated on every root, even beside an unconditional allow", () => {
		const facts: Facts = {
			"subject.team": { types: ["string"], required: true },
			"resource.owner.name": { types: ["string"] },
			"context.mfa": { types: ["boolean"], required: true },
		};
		const person = { ...subject, attributes: { team: "a" } };
		const valid = { subject: person, context: { mfa: true } };
		expect(strictCheck(facts, requestOf({}, valid))).toMatchObject({
			decision: { code: "ALLOWED" },
		});
		for (const [attributes, extra] of [
			[{}, { ...valid, subject }],
			[{}, { ...valid, subject: { ...subject, attributes: { team: 1 } } }],
			[{ owner: { name: 1 } }, valid],
			[{}, { subject: person }],
			[{}, { ...valid, context: {} }],
			[{}, { ...valid, context: { mfa: "yes" } }],
		] as const)
			expect(strictCheck(facts, requestOf(attributes, extra))).toEqual(refused as never);
	});

	test("absent optional stays absent, and permitted null stays present", () => {
		const facts: Facts = { "resource.left": { types: ["string", "null"] } };
		const where = (value: boolean) => ({ fact: "resource.left", operator: "exists", value });
		const present = { ...allow, where: where(true) };
		const absent = { ...allow, where: where(false) };
		for (const [attributes, rule, code] of [
			[{}, absent, "ALLOWED"],
			[{}, present, "NOT_GRANTED"],
			[{ left: null }, present, "ALLOWED"],
			[{ left: null }, absent, "NOT_GRANTED"],
		] as const)
			expect(strictCheck(facts, requestOf(attributes), rule)).toMatchObject({ decision: { code } });
	});

	test("the reserved identity is never shadowed by an attribute", () => {
		const where = {
			all: [
				{ fact: "subject.id", operator: "equals", value: "s" },
				{ fact: "resource.id", operator: "equals", value: "d" },
			],
		};
		const request = requestOf(
			{ id: 7, type: 7 },
			{ subject: { ...subject, attributes: { id: 7, type: 7 } } },
		);
		expect(strictCheck({}, request, { ...allow, where })).toMatchObject({
			decision: { code: "ALLOWED" },
		});
	});

	test("a fact required by one action stays out of the others", () => {
		const { authorizer } = compiled(
			compileStrictPolicy(
				policyOf({ effect: "allow", permission: "doc:*" }),
				schemaOf(
					{},
					{
						doc: {
							actions: { read: { "resource.status": { types: ["string"], required: true } } },
						},
					},
				),
			),
		);
		expect(authorizer.check(requestOf())).toEqual(refused as never);
		expect(authorizer.check(requestOf({}, { permission: "doc:publish" }))).toMatchObject({
			decision: { code: "ALLOWED" },
		});
	});

	test("an empty array value satisfies its declaration and reaches Core", () => {
		const facts: Facts = { "resource.tags": { types: [{ array: "string" }], required: true } };
		const where = { fact: "resource.tags", operator: "equals", value: [] };
		expect(strictCheck(facts, requestOf({ tags: [] }), { ...allow, where })).toMatchObject({
			decision: { code: "ALLOWED" },
		});
		expect(strictCheck(facts, requestOf({ tags: [1] }), { ...allow, where })).toEqual(
			refused as never,
		);
	});

	test("both point variants are fresh and frozen and hold exactly their keys", () => {
		const { authorizer } = compiled(
			compileStrictPolicy(
				policyOf(allow),
				schemaOf({ "resource.left": { types: ["string"], required: true } }),
			),
		);
		for (const [request, keys] of [
			[requestOf({ left: "a" }), ["kind", "decision"]],
			[requestOf(), ["kind", "code"]],
		] as const) {
			const point = authorizer.check(request);
			expectFrozen(point, keys);
			expect(authorizer.check(request)).toEqual(point);
			expect(authorizer.check(request)).not.toBe(point);
		}
	});
});

describe("the public entry", () => {
	const schema = schemaOf({ "resource.left": { types: ["string"], required: true } });

	test("a decision holds exactly kind and decision, and a refusal exactly kind and code", () => {
		const { authorizer } = compiled(compileStrictPoint(policyOf(allow), schema));
		expectFrozen(authorizer, ["check"]);
		const request = requestOf({ left: "a" });
		const decided = authorizer.check(request);
		expectFrozen(decided, ["kind", "decision"]);
		expect(decided).toEqual({
			kind: "decision",
			decision: createAuthorizer(policyOf(allow) as never).check(request as never),
		});
		const refused = authorizer.check(requestOf());
		expectFrozen(refused, ["kind", "code"]);
		expect(refused).toEqual({ kind: "refused", code: "FACTS_INVALID" });
	});

	test("a missing optional fact is no refusal, and a present one must match its types", () => {
		const optional = schemaOf({ "resource.left": { types: ["string"] } });
		const { authorizer } = compiled(compileStrictPoint(policyOf(allow), optional));
		expect(authorizer.check(requestOf())).toMatchObject({
			kind: "decision",
			decision: { allowed: true, code: "ALLOWED" },
		});
		expect(authorizer.check(requestOf({ left: 1 }))).toEqual({
			kind: "refused",
			code: "FACTS_INVALID",
		});
	});

	test.each<[string, unknown, string]>([
		["equals", 17, "NOT_GRANTED"],
		["notEquals", 17, "ALLOWED"],
		["oneOf", [17], "NOT_GRANTED"],
		["noneOf", [17], "ALLOWED"],
	])("a disjoint %s is rejected with a message that holds for it", (operator, value, code) => {
		const policy = policyOf({ ...allow, where: { fact: "resource.left", operator, value } });
		// Core accepts the comparison, and a negative one is true, so the message may not say otherwise.
		const request = requestOf({ left: "a" });
		expect(createAuthorizer(policy as never).check(request as never).code).toBe(code as never);
		expect(compileStrictPoint(policy, schema)).toEqual({
			ok: false,
			diagnostics: [
				{
					severity: "error",
					code: "INCOMPATIBLE_OPERANDS",
					pointer: OPERATOR,
					message: "No declared type of the fact is compatible with this operator and operand.",
				},
			],
			truncated: false,
		});
	});
});

describe("the point seam", () => {
	/** The compiled policy with its rule lookups counted; assignment checks use `has` instead. */
	function counted(policy: unknown = policyOf(allow)) {
		const source = compilePolicy(policy);
		const counts = { rules: 0, validator: 0 };
		const roles = {
			has: (role: string) => source.roles.has(role),
			get: (role: string) => {
				counts.rules++;
				return source.roles.get(role);
			},
		};
		const spied = { policy: source.policy, roles } as unknown as CompiledPolicy;
		const strict = (verdict: () => unknown) =>
			createStrictPointAuthorizer(spied, (() => {
				counts.validator++;
				return verdict();
			}) as StrictFactValidator);
		return { counts, spied, strict, legacy: createCompiledAuthorizer(source) };
	}

	test("the facade is frozen and offers only check", () => {
		expectFrozen(
			counted().strict(() => undefined),
			["check"],
		);
	});

	test("invalid input keeps its legacy denial and never reaches the validator", () => {
		const { counts, strict, legacy } = counted();
		const authorizer = strict(() => "FACTS_INVALID");
		const other = { type: "folder", id: "f" };
		const accessor = Object.defineProperty({ ...requestOf() }, "subject", {
			enumerable: true,
			get: () => {
				throw new Error("getter invoked");
			},
		});
		const cases: [string, unknown][] = [
			["INVALID_REQUEST", undefined],
			["INVALID_REQUEST", accessor],
			["INVALID_REQUEST", requestOf({}, { extra: 1 })],
			["INVALID_SUBJECT", requestOf({}, { subject: { type: "person" } })],
			["INVALID_SUBJECT", requestOf({}, { principals: [subject] })],
			["INVALID_ASSIGNMENT", requestOf({}, { assignments: [{}] })],
			["INVALID_REQUEST", requestOf({}, { context: [] })],
			["INVALID_REQUEST", requestOf({}, { permission: "doc:delete" })],
			["INVALID_REQUEST", requestOf({}, { field: "a..b" })],
			["RESOURCE_MISMATCH", requestOf({}, { resource: { ref: other } })],
			["UNKNOWN_ROLE", requestOf({}, { assignments: [{ ...assignments[0], role: "gone" }] })],
			[
				"INVALID_ASSIGNMENT",
				requestOf(
					{},
					{ assignments: [{ ...assignments[0], scope: { resource: other, appliesTo: "self" } }] },
				),
			],
		];
		for (const [code, request] of cases) {
			const decision = legacy.check(request as never);
			expect(decision.code).toBe(code as never);
			expect(authorizer.check(request as never)).toEqual({ kind: "decision", decision });
		}
		expect(counts).toEqual({ rules: 0, validator: 0 });
	});

	test("target, then assignments, then facts decide a request that fails all three", () => {
		const { counts, strict } = counted();
		const authorizer = strict(() => "FACTS_INVALID");
		const badAssignment = { assignments: [{ ...assignments[0], role: "gone" }] };
		const badTarget = { resource: { ref, ancestors: [ref], attributes: {} } };
		expect(authorizer.check(requestOf({}, { ...badAssignment, ...badTarget }))).toMatchObject({
			kind: "decision",
			decision: { code: "RESOURCE_MISMATCH" },
		});
		expect(counts.validator).toBe(0);
		expect(authorizer.check(requestOf({}, badAssignment))).toMatchObject({
			kind: "decision",
			decision: { code: "UNKNOWN_ROLE" },
		});
		expect(counts.validator).toBe(0);
		expect(authorizer.check(requestOf())).toEqual({ kind: "refused", code: "FACTS_INVALID" });
		expect(counts).toEqual({ rules: 0, validator: 1 });
	});

	test("a refusal evaluates no rule beside an unconditional allow", () => {
		const verdicts: [() => unknown, string][] = [
			[() => "FACTS_INVALID", "FACTS_INVALID"],
			[
				() => {
					throw new Error("validator fault");
				},
				"INTERNAL_ERROR",
			],
			...[null, false, true, 0, "", "INTERNAL_ERROR", {}, Promise.resolve(undefined)].map(
				(value): [() => unknown, string] => [() => value, "INTERNAL_ERROR"],
			),
		];
		for (const [verdict, code] of verdicts) {
			const { counts, strict } = counted();
			const authorizer = strict(verdict);
			const point = authorizer.check(requestOf());
			expect(point).toEqual({ kind: "refused", code } as never);
			expectFrozen(point, ["kind", "code"]);
			expect(counts).toEqual({ rules: 0, validator: 1 });
			expect(authorizer.check(requestOf())).not.toBe(point);
		}
	});

	test("a pass returns the legacy decision after one validation of the captured target", () => {
		const { counts, spied, legacy } = counted();
		const seen: Parameters<StrictFactValidator>[0][] = [];
		const authorizer = createStrictPointAuthorizer(spied, (candidate) => {
			seen.push(candidate);
			return undefined;
		});
		const request = requestOf({ left: "a" }, { context: { mfa: true } });
		expect(authorizer.check(request)).toEqual({
			kind: "decision",
			decision: legacy.check(request),
		});
		expect(counts.rules).toBe(1);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			input: { subject, assignments, context: { mfa: true } },
			resource: { ref, ancestors: [], attributes: { left: "a" } },
			resourceType: "doc",
			action: "read",
		});
		expect(Object.isFrozen(seen[0]?.input)).toBe(true);
		expect(Object.isFrozen(seen[0]?.resource.attributes)).toBe(true);
	});

	test("an evaluation fault after validation is the legacy malformed decision", () => {
		const source = compilePolicy(policyOf(allow));
		const faulty = {
			policy: source.policy,
			roles: {
				has: () => true,
				get: () => {
					throw new Error("evaluator fault");
				},
			},
		} as unknown as CompiledPolicy;
		let calls = 0;
		const point = createStrictPointAuthorizer(faulty, () => {
			calls++;
			return undefined;
		}).check(requestOf());
		expect(point).toEqual({
			kind: "decision",
			decision: createCompiledAuthorizer(faulty).check(requestOf()),
		});
		expect(point).toMatchObject({ decision: { allowed: false, code: "INVALID_REQUEST" } });
		expect(calls).toBe(1);
	});

	test("the request is captured once, exactly as the legacy check captures it", () => {
		const policy = policyOf(allow);
		const observe = (check: (request: AuthorizationRequest) => unknown) => {
			const counts: Record<string, number> = {};
			const watch = <T extends object>(name: string, target: T): T => {
				const count = (trap: string) => {
					counts[`${name}.${trap}`] = (counts[`${name}.${trap}`] ?? 0) + 1;
				};
				return new Proxy(target, {
					get(source, key) {
						count("get");
						return Reflect.get(source, key);
					},
					ownKeys(source) {
						count("ownKeys");
						return Reflect.ownKeys(source);
					},
					getOwnPropertyDescriptor(source, key) {
						count("descriptor");
						return Reflect.getOwnPropertyDescriptor(source, key);
					},
				});
			};
			const attributes = watch("attributes", { left: "a" });
			const assignment = watch("assignment", {
				subject,
				role: "reader",
				scope: { resource: ref, appliesTo: "self" },
			});
			check(
				watch(
					"request",
					requestOf(
						{},
						{
							subject: watch("subject", { ...subject, attributes: watch("team", { team: "a" }) }),
							assignments: [assignment],
							resource: watch("resource", { ref, ancestors: [], attributes }),
							context: watch("context", { mfa: true }),
						},
					),
				),
			);
			return counts;
		};
		const { authorizer } = compiled(
			compileStrictPolicy(
				policy,
				schemaOf({
					"subject.team": { types: ["string"], required: true },
					"resource.left": { types: ["string"], required: true },
					"context.mfa": { types: ["boolean"], required: true },
				}),
			),
		);
		const strict = observe((request) =>
			expect(authorizer.check(request)).toMatchObject({ decision: { code: "ALLOWED" } }),
		);
		expect(strict).toEqual(
			observe((request) => createAuthorizer(policy as never).check(request as never)),
		);
		for (const name of [
			"request",
			"subject",
			"team",
			"assignment",
			"resource",
			"attributes",
			"context",
		])
			expect([name, strict[`${name}.ownKeys`], strict[`${name}.get`]]).toEqual([
				name,
				1,
				undefined,
			]);
	});

	test("caller mutation after capture changes neither the facts nor the decision", () => {
		const attributes: Record<string, unknown> = { left: "a" };
		const held = [...assignments];
		const request = requestOf(attributes, { assignments: held }) as unknown as Record<
			string,
			unknown
		>;
		let seen: unknown;
		const where = { fact: "resource.left", operator: "equals", value: "a" };
		const point = createStrictPointAuthorizer(
			compilePolicy(policyOf({ ...allow, where })),
			(candidate) => {
				attributes.left = "b";
				held.length = 0;
				request.permission = "doc:publish";
				seen = candidate.resource.attributes.left;
				return undefined;
			},
		).check(request as unknown as AuthorizationRequest);
		expect(seen).toBe("a");
		expect(point).toMatchObject({ decision: { code: "ALLOWED", permission: "doc:read" } });
	});

	test("no decision observer or fault reporter sees a strict check", () => {
		const policy = policyOf(allow);
		const schema = schemaOf({ "resource.left": { types: ["string"], required: true } });
		const { authorizer } = compiled(compileStrictPolicy(policy, schema));
		const seen: string[] = [];
		const observed = createCompiledAuthorizer(
			compilePolicy(policy),
			() => seen.push("fault"),
			() => seen.push("decision"),
		);
		expect(authorizer.check(requestOf()).kind).toBe("refused");
		expect(authorizer.check(requestOf({ left: "a" })).kind).toBe("decision");
		expect(seen).toEqual([]);
		observed.check(requestOf());
		expect(seen).toEqual(["decision"]);
	});

	test("inherited prototype properties neither satisfy required facts nor drop the wrapper", () => {
		const policy = policyOf(allow);
		const schema = schemaOf({ "context.ip": { types: ["string"], required: true } });
		const { authorizer } = compiled(compileStrictPolicy(policy, schema));
		const proto = Object.prototype as Record<string, unknown>;
		Object.defineProperty(proto, "context", {
			value: { ip: "127.0.0.1" },
			configurable: true,
			writable: true,
		});
		try {
			expect(authorizer.check(requestOf())).toEqual({ kind: "refused", code: "FACTS_INVALID" });
		} finally {
			delete proto.context;
		}
		Object.defineProperty(proto, "kind", {
			value: "refused",
			configurable: true,
			writable: true,
		});
		try {
			const allowed = authorizer.check(requestOf({}, { context: { ip: "127.0.0.1" } }));
			expect(Object.hasOwn(allowed, "kind")).toBe(true);
			expect(allowed).toMatchObject({ kind: "decision", decision: { code: "ALLOWED" } });
			const denied = authorizer.check(requestOf({}, { assignments: "invalid" }));
			expect(Object.hasOwn(denied, "kind")).toBe(true);
			expect(denied).toMatchObject({ kind: "decision", decision: { allowed: false } });
		} finally {
			delete proto.kind;
		}
	});
});
