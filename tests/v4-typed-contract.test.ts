import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createAuthorizer, definePolicy, projectAllowedFields } from "../src/index";
import { canonicalValueJson } from "../src/internal/canonical";
import { compilePolicy as compileCorePolicy } from "../src/internal/policy";
import { bindTyped, createCompiledAuthorizer } from "../src/internal/runtime";
import { captureDocument, Findings } from "../src/internal/typed/capture";
import { emitProgram, lowerProgram } from "../src/internal/typed/emit";
import { createHandle } from "../src/internal/typed/handle";
import {
	type CompilePolicyV2Result,
	compilePolicyV2,
	type TypedAuthorizer,
	type TypedDiagnosticCode,
} from "../src/typed";
import { encode, type Json, reverseKeys } from "./typed-canonical-json";

const acceptance = join(import.meta.dir, "../verification/acceptance");
const text = (file: string) => readFileSync(join(acceptance, file), "utf8");
const parse = (file: string) => JSON.parse(text(file));
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type Fields = Record<string, unknown>;
type Finding = readonly [code: TypedDiagnosticCode, pointer: string];

const field = (type: unknown, rest: Fields = {}) => ({
	type,
	required: true,
	nullable: false,
	...rest,
});
const BOOL = field("bool");
const ORG = { type: "org", id: "o" };
const DOC = { type: "doc", id: "d" };
const USER = { type: "user", id: "u" };
const TEAM = { type: "team", id: "t" };
const GRANT = {
	subject: USER,
	role: "a",
	scope: { resource: ORG, appliesTo: "descendants" },
};

/** A small document: `doc` under `org`, one role `a`, and the bools `context.x` and `resource.y`. */
function document(rules: unknown = [], rest: Fields = {}): Fields {
	return {
		format: "rolebook-policy",
		version: 2,
		definitions: {},
		schema: schema(),
		resources: {
			org: { actions: ["read"] },
			doc: { parent: "org", actions: ["read", "edit"] },
		},
		roles: { a: { scope: "org", rules } },
		...rest,
	};
}
function schema(rest: Fields = {}): Fields {
	return { subject: {}, context: { x: BOOL }, resources: { org: {}, doc: { y: BOOL } }, ...rest };
}
const allow = (when?: unknown, rest: Fields = {}) => ({
	effect: "allow",
	permission: "doc:read",
	...(when === undefined ? {} : { when }),
	...rest,
});
const X = { fact: "context.x" };
const Y = { fact: "resource.y" };

function request(rest: Fields = {}, attributes: Fields = { y: true }): Fields {
	return {
		subject: USER,
		assignments: [GRANT],
		context: { x: true },
		permission: "doc:read",
		resource: { ref: DOC, ancestors: [ORG], attributes },
		...rest,
	};
}

function handleOf(input: unknown): TypedAuthorizer {
	const result = compilePolicyV2(input);
	if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
	return result.handle;
}
// The requests below are often malformed on purpose.
type Loose = {
	readonly [method in "check" | "explain" | "allowedScopes" | "bind"]: (
		value: unknown,
		options?: unknown,
	) => any;
} & { readonly project: (value: unknown, record: unknown) => any };
const loose = (handle: unknown) => handle as Loose;
const open = (input: unknown) => loose(handleOf(input));

function findings(input: unknown): Finding[] {
	const result = compilePolicyV2(input);
	if (result.ok) return [];
	expect(Object.keys(result).sort()).toEqual(["diagnostics", "ok", "truncated"]);
	expect(result.truncated).toBe(false);
	return result.diagnostics.map(({ code, source, use, message }) => {
		expect(use).toBe(source);
		expect(message.length).toBeGreaterThan(0);
		return [code, source];
	});
}

function program(input: unknown) {
	const found = new Findings();
	const captured = captureDocument(input, found);
	if (captured === undefined || found.any) throw new Error("malformed");
	const emitted = emitProgram(captured, found);
	expect(found.any).toBe(false);
	return emitted;
}

function expectDeeplyFrozen(value: unknown, seen = new Set<unknown>()): void {
	if (value === null || typeof value !== "object" || seen.has(value)) return;
	seen.add(value);
	expect(Object.isFrozen(value)).toBe(true);
	for (const key of Reflect.ownKeys(value))
		expectDeeplyFrozen((value as Record<PropertyKey, unknown>)[key], seen);
}

const REFUSED = { kind: "refused", code: "FACTS_INVALID", reason: "INVALID_DATA" };
const FAULT = { kind: "refused", code: "INTERNAL_ERROR" };
const codeOf = (result: { kind: string; code?: string; decision?: { code: string } }) =>
	result.decision?.code ?? result.code;

describe("the first complete compiler vector", () => {
	const VECTOR = "vectors/enabled";
	const PROGRAM = "5c9150174a77e44e003719ea1a000a6051e96dae83904fb53a201d04c996776b";
	const ORIGINS = "0c6ed2bdf54ba2932bf9b5613774bb37efeee2f7064e6fd8004a2831d1f61e61";

	test.each([
		["as written", (input: Json) => input],
		["with every key inserted in the opposite order", reverseKeys],
	])("emits the hand-written bytes, %s", (_title, order) => {
		const { program: emitted, origins } = program(order(parse(`${VECTOR}/input.json`)));
		// Bytes first. A digest compared alone would not say what differs.
		expect(encode(emitted as unknown as Json)).toBe(text(`${VECTOR}/program.json`));
		expect(encode(origins as unknown as Json)).toBe(text(`${VECTOR}/origins.json`));
		expect(sha256(encode(emitted as unknown as Json))).toBe(PROGRAM);
		expect(sha256(encode(origins as unknown as Json))).toBe(ORIGINS);
		// A second, separately written encoder agrees.
		expect(canonicalValueJson(emitted)).toBe(text(`${VECTOR}/program.json`));
		expect(canonicalValueJson(origins)).toBe(text(`${VECTOR}/origins.json`));
	});

	test("an edited pointer fails the origin comparison only", () => {
		const { program: emitted, origins } = program(parse(`${VECTOR}/input.json`));
		const moved = text(`${VECTOR}/origins.json`).replace("/when", "/moved");
		expect(encode(origins as unknown as Json)).not.toBe(moved);
		expect(encode(emitted as unknown as Json)).toBe(text(`${VECTOR}/program.json`));
	});

	const outcomes = [
		[{ enabled: true }, "ALLOWED"],
		[{ enabled: false }, "NOT_GRANTED"],
		[{}, "FACTS_INVALID"],
	] as const;
	test.each([
		["the source", () => import("../src/typed")],
		["the built file", () => import("../dist/typed.js")],
		["the package name", () => import("@rolebook/core/typed")],
	])("decides true, false and absent through %s", async (_title, load) => {
		const module = await load();
		expect(Object.keys(module)).toEqual(["compilePolicyV2"]);
		const result = module.compilePolicyV2(parse(`${VECTOR}/input.json`)) as CompilePolicyV2Result;
		if (!result.ok) throw new Error("refused");
		const handle = loose(result.handle);
		const assignments = [{ subject: USER, role: "a", scope: { resource: DOC, appliesTo: "self" } }];
		const point = {
			permission: "doc:read",
			resource: { ref: DOC, ancestors: [], attributes: {} },
		};
		for (const [context, code] of outcomes) {
			const binding = { subject: USER, assignments, context };
			for (const answer of [
				handle.check({ ...binding, ...point }),
				handle.explain({ ...binding, ...point }),
				handle.bind(binding).check(point),
				handle.bind(binding).explain(point),
			])
				expect(codeOf(answer)).toBe(code);
		}
	});
});

describe("Core semantics", () => {
	interface Rule {
		effect: "allow" | "deny";
		permission: string;
		fields?: string[];
		fact?: string;
	}
	const rules: Rule[] = [];
	for (const effect of ["deny", "allow"] as const)
		for (const permission of ["doc:read", "doc:*", "doc:edit"])
			for (const fact of [undefined, "context.x", "resource.y"])
				for (const fields of [undefined, ["a.b"]])
					rules.push({
						effect,
						permission,
						...(fact === undefined ? {} : { fact }),
						...(fields === undefined ? {} : { fields }),
					});

	/** Role `a` inherits the first rule from `base`, and a team holds it as well. */
	const roles = (list: object[]) => ({
		a: { scope: "org", inherits: ["base"], rules: list.slice(1) },
		base: { scope: "org", rules: list.slice(0, 1) },
	});
	const typed = (list: Rule[]) =>
		document([], {
			roles: roles(list.map(({ fact, ...rule }) => (fact ? { ...rule, when: { fact } } : rule))),
		});
	const legacy = (list: Rule[]) =>
		createAuthorizer({
			resources: document().resources,
			roles: roles(
				list.map(({ fact, ...rule }) =>
					fact ? { ...rule, where: { fact, operator: "equals", value: true } } : rule,
				),
			),
		} as never) as never as Loose;

	const assignments = [{ ...GRANT, subject: TEAM }];
	const variants: Fields[] = [
		{},
		{ field: "a" },
		{ field: "a.b" },
		{ permission: "nope" },
		{ permission: "doc:nope" },
		{ assignments: 3 },
	];

	/** A matcher call costs far more than the comparison, and there are 200,000 of them here. */
	const same = (actual: unknown, expected: unknown) => {
		if (!Bun.deepEquals(actual, expected, true)) expect(actual).toStrictEqual(expected);
		compared++;
	};
	let compared = 0;

	// The 1.x condition that holds exactly when a required bool is true decides the expected result.
	test.each(rules.map((rule, index) => [index, rule] as const))(
		"rule %i with every other rule gives the results of the equals-true policy",
		(_index, first) => {
			for (const second of rules) {
				const pair = [first, second];
				const handle = open(typed(pair));
				const core = legacy(pair);
				for (const x of [true, false])
					for (const y of [true, false])
						for (const variant of variants) {
							const point = request(
								{ principals: [TEAM], assignments, context: { x }, ...variant },
								{ y },
							);
							const decision = core.check(point);
							const { trace, traceTruncated, ...rest } = core.explain(point);
							same(rest, decision);
							const checked = { kind: "decision", decision, output: null };
							const explained = { ...checked, trace, traceTruncated };
							same(handle.check(point), checked);
							same(handle.explain(point), explained);
							const { permission, resource, field: name, ...binding } = point;
							const named = name === undefined ? {} : { field: name };
							const bound = handle.bind(binding);
							same(bound.check({ permission, resource, ...named }), checked);
							same(bound.explain({ permission, resource, ...named }), explained);
							const scope = { permission, scopeType: "org", ...named };
							const scopes = core.allowedScopes({ ...binding, ...scope });
							same(handle.allowedScopes({ ...binding, ...scope }), scopes);
							same(bound.allowedScopes(scope), scopes);
						}
			}
			expect(compared).toBeGreaterThan(0);
		},
		30_000,
	);

	test("an inherited rule and a group are attributed as Core attributes them", () => {
		const handle = open(typed([{ effect: "allow", permission: "doc:*", fact: "context.x" }]));
		const answer = handle.explain(request({ principals: [TEAM], assignments }));
		const matched = { effect: "allow", role: "base", permission: "doc:*", via: TEAM };
		expect(answer.decision.matched).toEqual(matched);
		expect(answer.trace).toEqual([
			{ ...matched, outcome: "matched", reason: "Rule matched all constraints." },
		]);
	});

	test("roles that share an inherited rule share one compiled rule", () => {
		const { program: emitted } = program(
			document([allow(X), allow()], {
				roles: {
					a: { scope: "org", rules: [allow(X), allow()] },
					b: { scope: "org", inherits: ["a"], rules: [allow(Y)] },
					c: { scope: "org", inherits: ["b", "a"], rules: [] },
				},
			}),
		);
		const { roles: compiled, policy } = lowerProgram(emitted);
		const [a, b, c] = ["a", "b", "c"].map((role) => compiled.get(role) ?? []);
		expect(b?.map(({ id }) => id)).toEqual(["a:0", "a:1", "b:0"]);
		expect(b?.[0]).toBe(a?.[0]);
		expect(c?.map((rule) => b?.includes(rule))).toEqual([true, true, true]);
		for (const rule of c ?? []) {
			expect(Object.getPrototypeOf(rule)).toBeNull();
			expect(Object.isFrozen(rule)).toBe(true);
			expect("when" in rule).toBe(rule.id !== "a:1");
			expect(Object.hasOwn(rule, "where")).toBe(rule.id !== "a:1");
		}
		expect(Object.keys(policy).sort()).toEqual(["resources", "roles"]);
	});

	test("without the typed condition the stand-in never grants and always denies", () => {
		for (const [effect, code] of [
			["allow", "NOT_GRANTED"],
			["deny", "EXPLICIT_DENY"],
		] as const) {
			const { program: emitted } = program(
				document([allow(), { ...allow(X), effect }].slice(effect === "allow" ? 1 : 0)),
			);
			const { policy } = lowerProgram(emitted);
			const core = createCompiledAuthorizer(compileCorePolicy(policy)) as never as Loose;
			expect(core.check(request()).code).toBe(code);
		}
	});

	test("no decision carries a policy version", () => {
		const handle = open(document([allow(X)]));
		for (const variant of [{}, { context: { x: false } }, ...variants]) {
			for (const { decision } of [handle.check(request(variant)), handle.explain(request(variant))])
				expect(Object.hasOwn(decision, "policyVersion")).toBe(false);
		}
	});
});

describe("explain", () => {
	test("a rule past the trace limit still decides", () => {
		const no = Array.from({ length: 64 }, () => allow(X));
		const answer = open(document([...no, allow(Y)])).explain(request({ context: { x: false } }));
		expect(answer.decision.code).toBe("ALLOWED");
		expect(answer.trace).toHaveLength(64);
		expect(new Set(answer.trace.map((entry: Fields) => entry.outcome))).toEqual(
			new Set(["not_matched"]),
		);
		expect(answer.traceTruncated).toBe(true);
		const exact = open(document(no)).explain(request({ context: { x: false } }));
		expect([exact.trace.length, exact.traceTruncated]).toEqual([64, false]);
	});

	const early: [string, Fields][] = [
		["INVALID_REQUEST", { permission: "nope" }],
		["INVALID_REQUEST", { extra: 1 }],
		["INVALID_REQUEST", { context: 1 }],
		["INVALID_SUBJECT", { subject: 1 }],
		["INVALID_ASSIGNMENT", { assignments: 1 }],
		["UNKNOWN_ROLE", { assignments: [{ ...GRANT, role: "b" }] }],
		["RESOURCE_MISMATCH", { resource: 1 }],
	];
	test.each(early)("an early %s keeps an empty trace: %j", (code, variant) => {
		const handle = open(document([allow(X)]));
		// The facts are invalid too. Core's answer comes first.
		const point = request({ context: {}, ...variant });
		const answer = handle.explain(point, { detail: "conditions" });
		expect(answer).toStrictEqual({
			kind: "decision",
			decision: handle.check(point).decision,
			output: null,
			trace: [],
			traceTruncated: false,
			optionsRejected: true,
		});
		expect(answer.decision.code).toBe(code);
		expect(handle.explain(point)).not.toHaveProperty("optionsRejected");
	});

	test("condition detail and malformed options are reported and change nothing else", () => {
		const handle = open(document([allow(X)]));
		let calls = 0;
		const getter = {
			get detail() {
				calls++;
				throw new Error("called");
			},
		};
		const plain = handle.explain(request());
		for (const options of [undefined, {}, { detail: undefined }])
			expect(handle.explain(request(), options)).toStrictEqual(plain);
		for (const options of [
			{ detail: "conditions" },
			{ detail: "all" },
			{ detail: "conditions", extra: 1 },
			getter,
			null,
			1,
			[],
		])
			for (const answer of [
				handle.explain(request(), options),
				handle
					.bind({ subject: USER, assignments: [GRANT], context: { x: true } })
					.explain({ permission: "doc:read", resource: request().resource }, options),
			])
				expect(answer).toStrictEqual({ ...plain, optionsRejected: true });
		// Refused facts end the request before the options matter.
		expect(handle.explain(request({ context: {} }), getter)).toStrictEqual(REFUSED);
		expect(calls).toBe(0);
	});
});

describe("project", () => {
	const deny = (fields: string[], when?: unknown) => ({
		...allow(when, { fields }),
		effect: "deny",
	});
	const { permission, resource, ...binding } = request();
	/** The one-shot and the bound answer, which must be equal. */
	const both = (handle: Loose, record: unknown, rest: Fields = {}, attributes?: Fields) => {
		const point = request(rest, attributes);
		const { permission: name, resource: target, field: of, ...bound } = point;
		const answer = handle.project(point, record);
		const named = of === undefined ? {} : { field: of };
		const again = handle
			.bind(bound)
			.project({ permission: name, resource: target, ...named }, record);
		expect(again).toStrictEqual(answer);
		return answer;
	};
	const BANK = { bank: { iban: "i", name: "n" }, total: 3 };

	test("a denied leaf is left out, although the whole read and its parent are denied", () => {
		const handle = open(document([deny(["bank.iban"]), allow()]));
		for (const rest of [{}, { field: "bank" }, { field: "bank.iban" }])
			expect(codeOf(handle.check(request(rest)))).toBe("EXPLICIT_DENY");
		const answer = both(handle, BANK);
		expect(Object.getPrototypeOf(answer.outputs)).toBeNull();
		expect({ ...answer, outputs: { ...answer.outputs } }).toStrictEqual({
			kind: "projection",
			projected: { bank: { name: "n" }, total: 3 },
			outputs: { "bank.name": null, total: null },
		});
		expect(answer.projected).not.toBe(BANK);
	});

	test("every leaf is decided as 1.x decides the same declared field", () => {
		const patterns = [undefined, ["a"], ["a.b"], ["a.*"], ["**"], ["*"], ["a.b.c"], ["d", "e.*"]];
		const rules = (["deny", "allow"] as const).flatMap((effect) =>
			patterns.flatMap((fields) =>
				[undefined, "context.x", "resource.y"].map((fact) => ({ effect, fields, fact })),
			),
		);
		const record = { a: { b: 1, c: [2, "x"] }, d: null, e: { f: { g: "s" } } };
		const fields = ["a.b", "a.c", "d", "e.f.g"];
		let some = 0;
		for (const first of rules)
			for (const second of rules) {
				const list = [first, second].map(({ effect, fields: names, fact }) => ({
					rule: { effect, permission: "doc:read", ...(names && { fields: names }) },
					fact,
				}));
				const handle = open(
					document(list.map(({ rule, fact }) => ({ ...rule, ...(fact && { when: { fact } }) }))),
				);
				const core = createAuthorizer({
					resources: document().resources,
					roles: {
						a: {
							scope: "org",
							rules: list.map(({ rule, fact }) => ({
								...rule,
								...(fact && { where: { fact, operator: "equals", value: true } }),
							})),
						},
					},
				} as never);
				for (const [x, y] of [
					[true, false],
					[false, true],
				]) {
					const point = request({ context: { x } }, { y });
					const expected = projectAllowedFields(core, { ...point, fields, record } as never);
					if (!expected.valid) throw new Error(expected.reason);
					const answer = handle.project(point, record);
					if (!Bun.deepEquals(answer.projected, expected.projected, true))
						expect(answer.projected).toStrictEqual(expected.projected);
					if (!Bun.deepEquals(Object.keys(answer.outputs), expected.allowed))
						expect(Object.keys(answer.outputs)).toEqual([...expected.allowed]);
					if (expected.allowed.length > 0 && expected.denied.length > 0) some++;
				}
			}
		expect(some).toBeGreaterThan(100);
	}, 30_000);

	test("nothing permitted is an empty projection", () => {
		for (const rules of [[], [deny(["**"]), allow()], [allow(X, { fields: ["other"] })]]) {
			const answer = both(open(document(rules)), BANK);
			expect(answer).toMatchObject({ kind: "projection", projected: {} });
			expect(Object.keys(answer.projected)).toEqual([]);
			expect(Object.keys(answer.outputs)).toEqual([]);
		}
	});

	test("refused facts fail the whole projection, also when no rule or no leaf needs them", () => {
		for (const handle of [open(document([allow()])), open(document([]))])
			for (const record of [BANK, {}, { a: {} }, null])
				for (const [rest, attributes] of [
					[{ context: {} }],
					[{ context: { x: 1 } }],
					[{ context: { x: true, z: 1 } }],
					[{}, {}],
				] as [Fields, Fields?][])
					expect(both(handle, record, rest, attributes)).toStrictEqual(REFUSED);
	});

	test("a refusal on any one leaf leaves no data of the others", () => {
		const { program: emitted } = program(
			document([allow(undefined, { fields: ["a", "c"] }), allow(X, { fields: ["b"] })]),
		);
		const compiled = lowerProgram(emitted);
		let asked = 0;
		// The facts pass for the first leaf and are refused for the second.
		const facts = loose(createHandle(compiled, () => ++asked !== 2));
		expect(facts.project(request(), { a: 1, b: 2, c: 3 })).toStrictEqual(REFUSED);
		expect(asked).toBe(2);
		// Only the rule for `b` runs a condition, and it cannot answer.
		const faulty = loose(createHandle(compiled, () => true));
		const point = request({ context: {} });
		expect(faulty.project(point, { a: 1, b: 2, c: 3 })).toStrictEqual(FAULT);
		expect(faulty.project(point, { a: 1, c: 3 })).toMatchObject({ projected: { a: 1, c: 3 } });
	});

	test("the facts are those of the requested action", () => {
		const overlay = { subject: {}, resource: {}, context: { limit: field("int") } };
		const handle = open(
			document([allow(), allow(undefined, { permission: "doc:edit" })], {
				schema: schema({ actions: { "doc:edit": overlay } }),
			}),
		);
		const session = handle.bind({ ...binding, context: { x: true, limit: "100" } });
		for (let round = 0; round < 2; round++) {
			expect(session.project({ permission, resource }, BANK).projected).toEqual(BANK);
			expect(session.project({ permission: "doc:edit", resource }, BANK)).toStrictEqual(REFUSED);
		}
	});

	const early: [string, Fields][] = [
		["INVALID_REQUEST", { permission: "nope" }],
		["INVALID_REQUEST", { permission: "doc:nope" }],
		["INVALID_REQUEST", { extra: 1 }],
		["INVALID_REQUEST", { context: 1 }],
		["INVALID_SUBJECT", { subject: 1 }],
		["INVALID_ASSIGNMENT", { assignments: 1 }],
		["UNKNOWN_ROLE", { assignments: [{ ...GRANT, role: "b" }] }],
		["RESOURCE_MISMATCH", { resource: { ...(resource as Fields), ref: ORG } }],
	];
	test.each(early)("Core's %s comes before the facts and the record: %j", (code, variant) => {
		const handle = open(document([allow()]));
		const point = request({ context: {}, ...variant });
		const { decision } = handle.check(point);
		expect(decision.code).toBe(code);
		for (const record of [BANK, {}, null])
			expect(handle.project(point, record)).toStrictEqual({
				kind: "invalid",
				code,
				reason: decision.reason,
			});
	});

	test("a field in the request is malformed, whatever it names", () => {
		const handle = open(document([allow()]));
		for (const name of ["bank.name", "total", "", null, 1])
			expect(both(handle, BANK, { field: name })).toMatchObject({
				kind: "invalid",
				code: "INVALID_REQUEST",
			});
		expect(both(handle, BANK, { field: undefined })).toMatchObject({ projected: BANK });
	});

	test("a malformed request or resource is Core's denial, and no getter runs", () => {
		const handle = open(document([allow()]));
		const bound = handle.bind(binding);
		const accessor = (value: object, key: string) =>
			Object.defineProperty({ ...value }, key, {
				enumerable: true,
				get: () => {
					throw new Error("called");
				},
			});
		for (const value of [null, 1, [], new Date(), accessor(request(), "permission")]) {
			expect(handle.project(value, BANK)).toMatchObject({ code: "INVALID_REQUEST" });
			expect(bound.project(value, BANK)).toMatchObject({ code: "INVALID_REQUEST" });
			expect(handle.bind(value).project({ permission, resource }, BANK)).toMatchObject({
				kind: "invalid",
				code: "INVALID_REQUEST",
			});
		}
		for (const value of [undefined, null, 1, accessor(resource as object, "attributes")])
			expect(both(handle, BANK, { resource: value })).toMatchObject({
				kind: "invalid",
				code: "RESOURCE_MISMATCH",
			});
	});

	test.each([
		["NaN", { attributes: { y: Number.NaN } }, "attributes.y"],
		["undefined", { attributes: { y: undefined } }, "attributes.y"],
		["a Date", { attributes: { y: new Date(0) } }, "attributes.y"],
		["NaN in an array", { attributes: { y: [true, Number.NaN] } }, "attributes.y[1]"],
		["NaN in an ancestor", { ancestors: [{ ...ORG, id: Number.NaN }] }, "ancestors[0].id"],
	] as [string, Fields, string][])(
		"an unsafe value in the resource has the reason check gives: %s",
		(_title, rest, path) => {
			const handle = open(document([allow()]));
			const unsafe = { ...(resource as Fields), ...rest };
			const { decision } = handle.check(request({ resource: unsafe }));
			expect(decision.reason).toContain(`(unsafe value at ${path})`);
			for (const record of [BANK, {}, null])
				expect(both(handle, record, { resource: unsafe })).toStrictEqual({
					kind: "invalid",
					code: "RESOURCE_MISMATCH",
					reason: decision.reason,
				});
			// What Core judges before the resource keeps its own code and reason.
			for (const [code, variant] of [
				["INVALID_SUBJECT", { subject: 1 }],
				["INVALID_REQUEST", { context: 1 }],
				["INVALID_REQUEST", { permission: "doc:nope" }],
				["INVALID_REQUEST", { extra: 1 }],
			] as [string, Fields][]) {
				const point = request({ ...variant, resource: unsafe });
				const first = handle.check(point).decision;
				expect(first.code).toBe(code);
				expect(handle.project(point, BANK)).toStrictEqual({
					kind: "invalid",
					code,
					reason: first.reason,
				});
			}
		},
	);

	test("every leaf is judged on one reading of the request", () => {
		const handle = open(document([allow(Y)]));
		let reads = 0;
		const shifting = new Proxy(
			{ y: true },
			{
				ownKeys: (own) => {
					if (++reads > 1) own.y = false;
					return Reflect.ownKeys(own);
				},
			},
		);
		const answer = handle.project(request({}, shifting), { a: 1, b: 2 });
		expect(answer.projected).toEqual({ a: 1, b: 2 });
		expect(reads).toBe(1);
	});

	const INVALID = {
		kind: "invalid",
		code: "INVALID_RECORD",
		reason: "The record cannot be projected.",
	};
	const getter = (key: string, rest: Fields = {}) =>
		Object.defineProperty({ ...rest }, key, {
			enumerable: true,
			get: () => {
				throw new Error("called");
			},
		});
	const nested = (levels: number): Fields => (levels === 1 ? { k: 1 } : { k: nested(levels - 1) });
	const cyclic: Fields = { a: 1 };
	cyclic.self = cyclic;
	const wide = (count: number) =>
		Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]));
	const many = (count: number) =>
		Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, {}]));
	const throwing = new Proxy(
		{},
		{
			ownKeys: () => {
				throw new Error("secret");
			},
		},
	);
	const { proxy: revoked, revoke } = Proxy.revocable({}, {});
	revoke();
	const opaque = new Proxy(
		{},
		{
			getPrototypeOf: () => {
				throw new Error("secret");
			},
		},
	);

	test.each([
		["no object", 1],
		["null", null],
		["an array", [1]],
		["a class instance", new Map()],
		["an accessor", getter("a", { b: 1 })],
		["a cycle", cyclic],
		["a name with a dot", { "a.b": 1 }],
		["a name with a dot beside its path", { a: { b: 1 }, "a.b": 2 }],
		["a name of the wrong form", { a: 1, "first name": 2 }],
		["an unsafe name", JSON.parse('{"__proto__":1,"a":1}')],
		["a number that is not finite", { a: 1, b: Number.NaN }],
		["a function", { a: 1, b: () => 1 }],
		["an object in an array", { a: 1, b: [{ c: 1 }] }],
		["a class instance inside", { a: 1, b: new Map() }],
		["17 levels", nested(17)],
		["65 leaves", wide(65)],
		["1,025 names", many(1025)],
		["a proxy that throws", throwing],
		["a proxy that throws inside", { a: 1, b: throwing }],
		["a revoked proxy", revoked],
		["a revoked proxy inside", { a: 1, b: revoked }],
		["a proxy without a readable prototype inside", { a: 1, b: opaque }],
	])("a record that cannot be projected gives no data: %s", (_title, record) => {
		expect(both(open(document([allow()])), record)).toStrictEqual(INVALID);
	});

	test("the record is read once, so a key that vanishes later cannot split the answer", () => {
		const reads: string[] = [];
		const once = (target: Fields, name: string) =>
			new Proxy(target, {
				ownKeys: (own) => {
					reads.push(name);
					return Reflect.ownKeys(own);
				},
				getOwnPropertyDescriptor: (own, key) => {
					const path = `${name}.${String(key)}`;
					const again = reads.includes(path);
					reads.push(path);
					return again ? undefined : Reflect.getOwnPropertyDescriptor(own, key);
				},
				get: () => {
					throw new Error("called");
				},
			});
		const record = once({ a: 1, b: once({ c: 2, d: 3 }, "r.b") }, "r");
		const answer = open(document([deny(["b.d"]), allow()])).project(request(), record);
		expect(answer.projected).toStrictEqual({ a: 1, b: { c: 2 } });
		expect(Object.keys(answer.outputs)).toEqual(["a", "b.c"]);
		expect(reads).toEqual(["r", "r.a", "r.b", "r.b", "r.b.c", "r.b.d"]);
	});

	test("a key without a property behind it is absent", () => {
		const record = new Proxy({ a: 1 } as Fields, { ownKeys: () => ["ghost", "a"] });
		const answer = both(open(document([allow()])), record);
		expect(answer.projected).toStrictEqual({ a: 1 });
		expect(Object.keys(answer.outputs)).toEqual(["a"]);
	});

	test("an array holds up to 128 elements, and all copied values together count up to 1,024", () => {
		const handle = open(document([allow()]));
		const list = (length: number) => Array.from({ length }, () => 1);
		// Each array counts as one value, and so does each of its elements.
		const lists = (last: number) =>
			Object.fromEntries([...Array(7).fill(128), last].map((size, i) => [`l${i}`, list(size)]));
		for (const record of [{ a: list(128) }, lists(120)])
			expect(both(handle, record).projected).toStrictEqual(record);
		for (const record of [{ a: list(129) }, lists(121)])
			expect(both(handle, record)).toStrictEqual(INVALID);
	});

	test("an accessor without a getter or a setter is refused as projectAllowedFields refuses it", () => {
		const record = Object.defineProperty({ b: 1 }, "a", {
			enumerable: true,
			get: undefined,
			set: undefined,
		} as never);
		const { resources } = document();
		for (const [rules, refused] of [
			[[allow()], true],
			[[deny(["a"]), allow()], false],
		] as const) {
			const core = createAuthorizer({
				resources,
				roles: { a: { scope: "org", rules } },
			} as never);
			const expected = projectAllowedFields(core, {
				...request(),
				fields: ["a", "b"],
				record,
			} as never);
			const answer = both(open(document(rules)), record);
			expect(expected.valid).toBe(!refused);
			if (refused) expect(answer).toStrictEqual(INVALID);
			else expect(answer.projected).toStrictEqual(expected.projected);
		}
	});

	test("hidden and symbol-keyed properties are ignored, in a record without a prototype too", () => {
		const record = Object.assign(Object.create(null), { a: 1, [Symbol("s")]: 2 });
		// Neither their names nor their number counts.
		for (let index = 0; index < 1025; index++)
			Object.defineProperty(record, `hidden ${index}`, { value: index });
		Object.defineProperty(record, "secret", {
			get: () => {
				throw new Error("called");
			},
		});
		const answer = both(open(document([allow()])), record);
		expect(answer.projected).toStrictEqual({ a: 1 });
		expect(Object.keys(answer.outputs)).toEqual(["a"]);
	});

	test("a denied leaf is never copied, so its value does not matter", () => {
		const handle = open(document([deny(["b"]), allow()]));
		for (const b of [() => 1, Number.NaN, new Map(), [{ c: 1 }], revoked, opaque])
			expect(both(handle, { a: 1, b }).projected).toStrictEqual({ a: 1 });
		expect(both(handle, getter("b", { a: 1 })).projected).toStrictEqual({ a: 1 });
	});

	test("the last value of each limit, and what counts as a leaf", () => {
		const handle = open(document([allow()]));
		for (const record of [wide(64), nested(16)])
			expect(both(handle, record).projected).toStrictEqual(record);
		expect(both(handle, many(1024)).projected).toStrictEqual({});
		const when = new Date(0);
		const answer = both(handle, {
			empty: {},
			absent: undefined,
			none: null,
			zero: -0,
			list: [],
			when,
			pair: [[1], null],
		});
		expect(answer.projected).toStrictEqual({
			none: null,
			zero: 0,
			list: [],
			when,
			pair: [[1], null],
		});
		expect(answer.projected.when).not.toBe(when);
		expect(Object.keys(answer.outputs)).toEqual(["none", "zero", "list", "when", "pair"]);
	});
});

describe("faults", () => {
	const faulty = (validFacts: () => boolean, evaluate: () => boolean, effect = "allow") => {
		const { program: emitted } = program(document([allow(), { ...allow(X), effect }]));
		const { policy, roles } = lowerProgram(emitted);
		const broken = (roles.get("a") ?? []).map((rule) =>
			"when" in rule ? { ...rule, when: { readsResource: false, evaluate } } : rule,
		);
		return loose(createHandle({ policy, roles: new Map([["a", broken]]) }, validFacts));
	};
	const fail = () => {
		throw new Error("secret");
	};
	const { permission, resource, ...binding } = request();
	const scope = { permission, scopeType: "org" };

	test.each([
		["the condition", faulty(() => true, fail, "deny")],
		["the check of the facts", faulty(fail, () => true)],
	])("a throw from %s is refused in every method", (_title, handle) => {
		const bound = handle.bind(binding);
		for (const answer of [
			handle.check(request()),
			handle.explain(request()),
			handle.project(request(), { a: 1 }),
			handle.project(request(), {}),
			bound.project({ permission, resource }, { a: 1 }),
			handle.allowedScopes({ ...binding, ...scope }),
			bound.check({ permission, resource }),
			bound.explain({ permission, resource }),
			bound.allowedScopes(scope),
		])
			expect(answer).toStrictEqual(FAULT);
	});

	test("a condition refuses to answer for a value that is not a bool", () => {
		const { program: emitted } = program(document([allow(X)]));
		const compiled = lowerProgram(emitted);
		const handle = loose(createHandle(compiled, () => true));
		expect(handle.check(request({ context: { x: 1 } }))).toStrictEqual(FAULT);
		expect(handle.check(request({ context: {} }))).toStrictEqual(FAULT);
		expect(() =>
			bindTyped(compiled, request({ context: {} }), "point", () => true).point(
				request({ context: {} }),
			),
		).toThrow("a condition is not a bool");
	});

	test("a malformed envelope is Core's denial, not a fault, and no getter runs", () => {
		let calls = 0;
		const accessor = (value: Fields, key: string) =>
			Object.defineProperty({ ...value }, key, {
				enumerable: true,
				get: () => {
					calls++;
					return value[key];
				},
			});
		const handle = open(document([allow(X)]));
		const wide = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, 1]));
		for (const value of [null, 1, [], new Date(), wide, accessor(request(), "context")]) {
			expect(codeOf(handle.check(value))).toBe("INVALID_REQUEST");
			expect(codeOf(handle.explain(value))).toBe("INVALID_REQUEST");
			expect(handle.allowedScopes(value)).toMatchObject({
				kind: "invalid",
				code: "INVALID_REQUEST",
			});
			const bound = handle.bind(value);
			expect(codeOf(bound.check({ permission, resource }))).toBe("INVALID_REQUEST");
			expect(bound.allowedScopes(scope)).toMatchObject({ kind: "invalid" });
		}
		const inner = accessor({ x: true }, "x");
		expect(codeOf(handle.check(request({ context: inner })))).toBe("INVALID_REQUEST");
		expect(calls).toBe(0);
	});
});

test("a one-shot envelope is read once for both the binding and the target", () => {
	const handle = open(document([allow(X)]));
	const scopes = {
		subject: USER,
		assignments: [GRANT],
		context: { x: true },
		permission: "doc:read",
		scopeType: "org",
	};
	for (const [method, envelope] of [
		["check", request()],
		["explain", request()],
		["allowedScopes", scopes],
	] as const) {
		let reads = 0;
		// From the second read on, the caller's object would answer for another user.
		const target = { ...envelope };
		const shifting = new Proxy(target, {
			ownKeys: (own) => {
				if (++reads > 1) own.subject = { type: "user", id: "other" };
				return Reflect.ownKeys(own);
			},
		});
		expect(handle[method](shifting)).toEqual(handle[method](envelope));
		expect(reads, method).toBe(1);
	}
});

describe("request facts", () => {
	const codes = (handle: Loose, point: Fields) => {
		const { permission, resource, ...binding } = point;
		const all = [
			handle.check(point),
			handle.explain(point),
			handle.bind(binding).check({ permission, resource }),
			handle.bind(binding).explain({ permission, resource }),
		];
		for (const answer of all) if (answer.kind === "refused") expect(answer).toStrictEqual(REFUSED);
		return [...new Set(all.map(codeOf))];
	};

	const TYPES: [type: unknown, valid: unknown[], invalid: unknown[]][] = [
		["bool", [true, false], [0, "true", {}]],
		["int", [0, -0, 2 ** 53 - 1, 1 - 2 ** 53], [0.5, 2 ** 53, "1", true]],
		["string", ["", "a", "\ud800"], [1, false, ["a"]]],
		[
			{ record: { a: field("int"), b: field("string", { required: false, nullable: true }) } },
			[{ a: 1 }, { a: 1, b: null }, { a: 1, b: "" }],
			[{}, { b: "x" }, { a: null }, { a: 1, b: 1 }, { a: 1, c: 1 }, [], "a", 1],
		],
		[{ array: "int" }, [[], [1, 2]], [[1, "2"], [null], [1.5], {}, "1", 1]],
		[
			{ array: { record: { a: field({ array: "bool" }) } } },
			[[], [{ a: [] }, { a: [true] }]],
			[[{ a: [1] }], [{}], [[true]]],
		],
	];
	test.each(TYPES)("type %j accepts its own values only", (type, valid, invalid) => {
		const places: ((value: unknown) => Fields)[] = [
			(value) => request({ subject: { ...USER, attributes: { v: value } } }),
			(value) => request({ context: { x: true, v: value } }),
			(value) => request({}, { y: true, v: value }),
		];
		const schemas = [
			{ subject: { v: field(type) } },
			{ context: { x: BOOL, v: field(type) } },
			{ resources: { org: {}, doc: { y: BOOL, v: field(type) } } },
		];
		for (const [index, place] of places.entries()) {
			// The rule reads nothing: an unused declaration is checked all the same.
			const handle = open(document([allow()], { schema: schema(schemas[index]) }));
			for (const value of valid) expect(codes(handle, place(value))).toEqual(["ALLOWED"]);
			for (const value of [...invalid, null])
				expect(codes(handle, place(value))).toEqual(["FACTS_INVALID"]);
		}
	});

	test("required, optional and nullable are separate", () => {
		const of = (rest: Fields) =>
			open(document([allow()], { schema: schema({ context: { v: field("int", rest) } }) }));
		const cases: [Fields, string, string][] = [
			[{}, "FACTS_INVALID", "FACTS_INVALID"],
			[{ required: false }, "ALLOWED", "FACTS_INVALID"],
			[{ nullable: true }, "FACTS_INVALID", "ALLOWED"],
			[{ required: false, nullable: true }, "ALLOWED", "ALLOWED"],
		];
		for (const [rest, absent, empty] of cases) {
			expect(codes(of(rest), request({ context: {} }))).toEqual([absent]);
			expect(codes(of(rest), request({ context: { v: null } }))).toEqual([empty]);
			expect(codes(of(rest), request({ context: { v: "1" } }))).toEqual(["FACTS_INVALID"]);
		}
		const { context: _context, ...without } = request();
		expect(codes(of({ required: false }), without)).toEqual(["ALLOWED"]);
		expect(codes(of({}), without)).toEqual(["FACTS_INVALID"]);
	});

	test("undeclared attributes are refused, whatever the rules read", () => {
		const handle = open(document([allow()]));
		for (const point of [
			request({ context: { x: true, z: 1 } }),
			request({ subject: { ...USER, attributes: { z: 1 } } }),
			request({}, { y: true, z: 1 }),
			request({}, { y: true, id: "d" }),
			request({ subject: { ...USER, attributes: { type: "user" } } }),
		])
			expect(codes(handle, point)).toEqual(["FACTS_INVALID"]);
	});

	test("invalid facts are refused before an unconditional rule, and after an assignment error", () => {
		for (const effect of ["allow", "deny"]) {
			const handle = open(document([{ ...allow(), effect }]));
			expect(codes(handle, request({ context: {} }))).toEqual(["FACTS_INVALID"]);
			const assignments = [{ ...GRANT, role: "b" }];
			expect(codes(handle, request({ context: {}, assignments }))).toEqual(["UNKNOWN_ROLE"]);
		}
	});

	test("Core's runtime limit of 64 keys applies before the schema", () => {
		const names = Array.from({ length: 65 }, (_, index) => `k${index}`);
		const context = (count: number, value: unknown) =>
			Object.fromEntries(names.slice(0, count).map((name) => [name, value]));
		const full = document([allow()], { schema: schema({ context: context(64, BOOL) }) });
		expect(codes(open(full), request({ context: context(64, true) }))).toEqual(["ALLOWED"]);
		expect(codes(open(full), request({ context: context(65, true) }))).toEqual(["INVALID_REQUEST"]);
		const over = document([], { schema: schema({ context: context(65, BOOL) }) });
		expect(findings(over)).toEqual([["LIMIT_EXCEEDED", "/schema/context"]]);
	});

	describe("declarations for one action", () => {
		const EMPTY = { subject: {}, context: {}, resource: {} };
		const overlays = schema({
			actions: {
				"doc:edit": {
					subject: { level: field("int") },
					context: { limit: field("int") },
					resource: { draft: BOOL },
				},
				"org:read": { ...EMPTY, resource: { plan: field("string") } },
			},
		});
		const input = document(
			[
				allow(X),
				allow({ fact: "resource.draft" }, { permission: "doc:edit" }),
				{ effect: "deny", permission: "doc:*", when: { fact: "resource.y" }, fields: ["secret"] },
			],
			{ schema: overlays },
		);
		const handle = open(input);
		const edit = (level: unknown, limit: unknown, draft: unknown) =>
			request(
				{
					permission: "doc:edit",
					subject: { ...USER, attributes: level === undefined ? {} : { level } },
					context: { x: true, ...(limit === undefined ? {} : { limit }) },
				},
				{ y: false, ...(draft === undefined ? {} : { draft }) },
			);

		test("are required for that action", () => {
			expect(codes(handle, edit(1, 100, true))).toEqual(["ALLOWED"]);
			expect(codes(handle, edit(1, 100, false))).toEqual(["NOT_GRANTED"]);
			for (const point of [
				edit(undefined, 100, true),
				edit("1", 100, true),
				edit(1, undefined, true),
				edit(1, "100", true),
				edit(1, 100, undefined),
				edit(1, 100, 1),
			])
				expect(codes(handle, point)).toEqual(["FACTS_INVALID"]);
		});

		test("are ignored for any other, absent, valid or mistyped", () => {
			for (const value of [undefined, 100, "100", { deep: [1] }]) {
				const point = { ...edit(value, value, value), permission: "doc:read" };
				expect(codes(handle, point)).toEqual(["ALLOWED"]);
			}
		});

		test("of another resource type do not reach a resource", () => {
			for (const permission of ["doc:read", "doc:edit"])
				expect(
					codes(handle, {
						...edit(1, 1, true),
						permission,
						resource: {
							ref: DOC,
							ancestors: [ORG],
							attributes: { y: true, draft: true, plan: "free" },
						},
					}),
				).toEqual(["FACTS_INVALID"]);
		});

		test("are chosen for each request of one binding, and never leak into the next", () => {
			const { subject, assignments } = edit(1, 1, true);
			const make = (limit: unknown) =>
				handle.bind({ subject, assignments, context: { x: true, limit } });
			const [good, bad] = [make(100), make("100")];
			const { resource } = edit(1, 1, true);
			for (let round = 0; round < 2; round++) {
				expect(codeOf(bad.check({ permission: "doc:read", resource }))).toBe("ALLOWED");
				expect(codeOf(good.check({ permission: "doc:edit", resource }))).toBe("ALLOWED");
				expect(codeOf(bad.check({ permission: "doc:edit", resource }))).toBe("FACTS_INVALID");
				expect(codeOf(good.check({ permission: "doc:read", resource }))).toBe("ALLOWED");
			}
		});

		test("are out of reach for a wildcard rule and for a rule of another action", () => {
			const rule = (permission: string, fact: string) =>
				findings(document([allow({ fact }, { permission })], { schema: overlays }));
			const flags = schema({
				actions: {
					"doc:edit": { subject: { s: BOOL }, context: { c: BOOL }, resource: { r: BOOL } },
				},
			});
			for (const fact of ["subject.s", "context.c", "resource.r"]) {
				const read = (permission: string) =>
					findings(document([allow({ fact }, { permission })], { schema: flags }));
				expect(read("doc:edit")).toEqual([]);
				for (const permission of ["doc:*", "doc:read"])
					expect(read(permission)).toEqual([["INVALID_NAME", "/roles/a/rules/0/when/fact"]]);
			}
			expect(rule("doc:*", "resource.y")).toEqual([]);
		});
	});

	describe("allowed scopes", () => {
		const scope = (rest: Fields = {}) => {
			const { resource: _resource, permission, ...binding } = request(rest);
			return { ...binding, permission, scopeType: "org" };
		};
		const BROAD = expect.objectContaining({ kind: expect.stringMatching(/^(scoped|broad)$/) });

		test("a rule that reads the resource stays a candidate", () => {
			const both = open(document([allow(Y), { ...allow(Y), effect: "deny" }]));
			expect(both.allowedScopes(scope())).toEqual(BROAD);
			const denied = open(document([allow(Y), { ...allow(X), effect: "deny" }]));
			expect(denied.allowedScopes(scope())).toEqual({ kind: "none" });
			expect(denied.allowedScopes(scope({ context: { x: false } }))).toEqual(BROAD);
		});

		test("subject and context are checked, and a refusal is never an empty set", () => {
			const handle = open(document([allow(Y)]));
			for (const context of [{}, { x: 1 }, { x: true, z: 1 }]) {
				expect(handle.allowedScopes(scope({ context }))).toStrictEqual(REFUSED);
				const { permission, scopeType, ...binding } = scope({ context });
				expect(handle.bind(binding).allowedScopes({ permission, scopeType })).toStrictEqual(
					REFUSED,
				);
			}
			expect(
				handle.allowedScopes(scope({ subject: { ...USER, attributes: { z: 1 } } })),
			).toStrictEqual(REFUSED);
			expect(handle.allowedScopes({ ...scope({ context: {} }), scopeType: "nope" })).toMatchObject({
				kind: "invalid",
			});
		});
	});
});

test("the handle, its answers and a refusal are deeply frozen, and the input is not kept", () => {
	const input = document([allow(X)]);
	const result = compilePolicyV2(input);
	expectDeeplyFrozen(result);
	const handle = open(input);
	expect(Object.keys(handle)).toEqual([
		"check",
		"explain",
		"project",
		"allowedScopes",
		"bind",
		"constructs",
	]);
	const { permission, resource, ...binding } = request();
	const bound = handle.bind(binding);
	expect(Object.keys(bound)).toEqual(["check", "explain", "project", "allowedScopes"]);
	const scope = { permission, scopeType: "org" };
	for (const value of [
		bound,
		handle.check(request()),
		handle.explain(request(), { detail: "conditions" }),
		handle.explain(request({ context: { x: false } })),
		handle.check(request({ context: {} })),
		handle.check(request({ permission: 1 })),
		handle.project(request(), { a: { b: [1, ["x"]] }, c: null }),
		handle.project(request(), 1),
		handle.project(request({ permission: 1 }), {}),
		handle.allowedScopes({ ...binding, ...scope }),
		handle.allowedScopes({ ...binding, ...scope, permission: 1 }),
		bound.explain({ permission, resource }),
		compilePolicyV2({}),
	])
		expectDeeplyFrozen(value);
	(input.roles as { a: { rules: unknown[] } }).a.rules.length = 0;
	(binding.context as Fields).x = false;
	expect(codeOf(handle.check(request()))).toBe("ALLOWED");
	expect(codeOf(bound.check({ permission, resource }))).toBe("ALLOWED");
});

describe("documents without a handle", () => {
	const WHEN = "/roles/a/rules/0/when";
	const when = (value: unknown) => findings(document([allow(value)]));
	const only = (code: TypedDiagnosticCode, pointer: string): Finding[] => [[code, pointer]];

	test("the invoice stops at exactly the constructs it needs", () => {
		const invoice = parse("invoice.json");
		expect(compilePolicyV2(invoice)).not.toHaveProperty("handle");
		expect(findings(invoice)).toEqual(
			[
				"/roles/reviewer/rules/2/output",
				"/roles/reviewer/rules/2/when",
				"/schema/context/today/type",
				"/schema/resources/invoice/end/type",
				"/schema/resources/invoice/start/type",
			].map((pointer) => ["UNIMPLEMENTED_CONSTRUCT", pointer]),
		);
	});

	test("an unknown version is reported alone", () => {
		for (const rest of [
			{ version: 1 },
			{ version: "2" },
			{ version: 3, roles: 1, extra: 1 },
			{ format: "rolebook" },
			{ format: undefined },
		])
			expect(findings(document([], rest))).toEqual(only("INVALID_VERSION", ""));
		expect(findings({})).toEqual(only("INVALID_VERSION", ""));
	});

	test.each([[null], [undefined], [1], ["{}"], [[]], [new Map()], [() => 1]])(
		"%p is no document",
		(value) => {
			expect(findings(value)).toEqual(only("INVALID_SHAPE", ""));
		},
	);

	const shapes: [string, unknown, Finding[]][] = [
		["an unknown top-level key", document([], { extra: 1 }), only("INVALID_SHAPE", "/extra")],
		[
			"a missing top-level key",
			(({ definitions: _definitions, ...rest }) => rest)(document()),
			only("INVALID_SHAPE", ""),
		],
		["no resources", document([], { resources: {} }), only("INVALID_SHAPE", "/resources")],
		["no roles", document([], { roles: {} }), only("INVALID_SHAPE", "/roles")],
		[
			"a role without rules",
			document(undefined, { roles: { a: { scope: "org" } } }),
			only("INVALID_SHAPE", "/roles/a"),
		],
		["rules that are no list", document({}), only("INVALID_SHAPE", "/roles/a/rules")],
		[
			"an effect",
			document([allow(X, { effect: "maybe" })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/effect"),
		],
		[
			"a permission",
			document([allow(X, { permission: 1 })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/permission"),
		],
		[
			"a set without a name",
			document([allow(X, { permission: { set: 1 } })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/permission/set"),
		],
		[
			"no fields",
			document([allow(X, { fields: [] })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/fields"),
		],
		[
			"a list with a hole",
			document([allow(X, { fields: new Array(1) })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/fields/0"),
		],
		[
			"a list with a property",
			document(Object.assign([allow()], { extra: 1 })),
			only("INVALID_SHAPE", "/roles/a/rules"),
		],
		[
			"a symbol key",
			document([{ ...allow(), [Symbol("s")]: 1 }]),
			only("INVALID_SHAPE", "/roles/a/rules/0"),
		],
		[
			"a condition written undefined",
			document([{ ...allow(), when: undefined }]),
			only("INVALID_SHAPE", WHEN),
		],
		[
			"an annotation",
			document([allow(X, { output: { labels: [1] } })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/output"),
		],
		[
			"a duplicate label",
			document([allow(X, { output: { labels: ["a", "a"], obligations: [] } })]),
			only("INVALID_SHAPE", "/roles/a/rules/0/output/labels/1"),
		],
		[
			"a recursive flag, a duplicate action and no action",
			document([], {
				resources: {
					doc: { actions: ["read", "read"] },
					org: { actions: [], recursive: false },
				},
			}),
			[
				["INVALID_SHAPE", "/resources/doc/actions/1"],
				["INVALID_SHAPE", "/resources/org/actions"],
				["INVALID_SHAPE", "/resources/org/recursive"],
			],
		],
		[
			"a definition",
			document([], { definitions: { f: 1 } }),
			only("INVALID_SHAPE", "/definitions/f"),
		],
		[
			"an empty set",
			document([], { permissionSets: { s: [] } }),
			only("INVALID_SHAPE", "/permissionSets/s"),
		],
	];
	test.each(shapes)("malformed: %s", (_title, input, expected) => {
		expect(findings(input)).toEqual(expected);
	});

	const TYPE = "/schema/context/x/type";
	const context = (declaration: unknown) =>
		document([], { schema: schema({ context: { x: declaration } }) });
	const names: [string, unknown, Finding[]][] = [
		["an unknown type", context(field("number")), only("INVALID_SCHEMA", TYPE)],
		["an unknown composite", context(field({ map: "int" })), only("INVALID_SCHEMA", TYPE)],
		["two composites", context(field({ array: "int", record: {} })), only("INVALID_SCHEMA", TYPE)],
		[
			"a declaration without nullable",
			context({ type: "int", required: true }),
			only("INVALID_SCHEMA", "/schema/context/x"),
		],
		[
			"a flag",
			context(field("int", { required: 1 })),
			only("INVALID_SCHEMA", "/schema/context/x/required"),
		],
		["an element type", context(field({ array: 1 })), only("INVALID_SCHEMA", `${TYPE}/array`)],
		[
			"a nested name",
			context(field({ record: { "a.b": BOOL } })),
			only("INVALID_NAME", `${TYPE}/record/a.b`),
		],
		[
			"names in a schema",
			document([], {
				schema: schema({
					context: JSON.parse(
						`{"a.b":${JSON.stringify(BOOL)},"__proto__":${JSON.stringify(BOOL)},"~/":${JSON.stringify(BOOL)}}`,
					),
				}),
			}),
			[
				["INVALID_NAME", "/schema/context/__proto__"],
				["INVALID_NAME", "/schema/context/a.b"],
				["INVALID_NAME", "/schema/context/~0~1"],
			],
		],
		[
			"built-in facts",
			document([], {
				schema: schema({
					subject: { id: BOOL },
					context: { type: BOOL, id: BOOL },
					resources: { org: {}, doc: { type: BOOL } },
				}),
			}),
			[
				["INVALID_SCHEMA", "/schema/resources/doc/type"],
				["INVALID_SCHEMA", "/schema/subject/id"],
			],
		],
		[
			"a missing and an extra resource map",
			document([], { schema: schema({ resources: { doc: {}, team: {} } }) }),
			[
				["INVALID_SCHEMA", "/schema/resources"],
				["INVALID_SCHEMA", "/schema/resources/team"],
			],
		],
		[
			"overlays",
			document([], {
				schema: schema({
					actions: {
						"doc:*": { subject: {}, context: {}, resource: {} },
						"doc:nope": { subject: {}, context: {}, resource: {} },
						"doc:read": {
							subject: { id: BOOL },
							context: { x: BOOL, id: BOOL },
							resource: { type: BOOL, y: BOOL },
						},
						"nope:read": { subject: {}, context: {}, resource: {} },
						"doc:edit": { subject: {}, context: {} },
						"org:read": { subject: {}, context: {}, resource: {} },
					},
				}),
			}),
			[
				["INVALID_NAME", "/schema/actions/doc:*"],
				["INVALID_SCHEMA", "/schema/actions/doc:edit"],
				["INVALID_NAME", "/schema/actions/doc:nope"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/context/x"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/resource/type"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/resource/y"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/subject/id"],
				["INVALID_NAME", "/schema/actions/nope:read"],
			],
		],
		[
			"overlay names",
			document([], {
				schema: schema({
					actions: {
						"doc:*": { subject: {}, context: {}, resource: {} },
						"doc:nope": { subject: {}, context: {}, resource: {} },
						"doc:read": {
							subject: { id: BOOL },
							context: { x: BOOL, id: BOOL },
							resource: { type: BOOL, y: BOOL },
						},
						"nope:read": { subject: {}, context: {}, resource: {} },
						"doc:read:x": { subject: {}, context: {}, resource: {} },
					},
				}),
			}),
			[
				["INVALID_NAME", "/schema/actions/doc:*"],
				["INVALID_NAME", "/schema/actions/doc:nope"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/context/x"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/resource/type"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/resource/y"],
				["INVALID_SCHEMA", "/schema/actions/doc:read/subject/id"],
				["INVALID_NAME", "/schema/actions/doc:read:x"],
				["INVALID_NAME", "/schema/actions/nope:read"],
			],
		],
		[
			"resources and roles",
			document([], {
				resources: {
					org: { actions: ["read", "a b"] },
					doc: { parent: "nope", actions: ["read"] },
					constructor: { actions: ["read"] },
				},
				schema: schema({ resources: { org: {}, doc: {}, constructor: {} } }),
				roles: {
					"a:b": { scope: "org", rules: [] },
					a: { scope: "nope", inherits: ["toString", "a:b"], rules: [] },
					b: { scope: "doc", inherits: ["a:b"], rules: [] },
				},
			}),
			[
				["INVALID_NAME", "/resources/constructor"],
				["INVALID_NAME", "/resources/doc/parent"],
				["INVALID_NAME", "/resources/org/actions/1"],
				["INVALID_NAME", "/roles/a/inherits/0"],
				["INVALID_NAME", "/roles/a/inherits/1"],
				["INVALID_NAME", "/roles/a/scope"],
				["INVALID_NAME", "/roles/a:b"],
				["INVALID_NAME", "/roles/b/inherits/0"],
			],
		],
	];
	test.each(names)("names and declarations: %s", (_title, input, expected) => {
		expect(findings(input)).toEqual(expected);
	});

	test("a rule's permission must be declared and in the role's scope, and its fields well formed", () => {
		const written = [
			"doc:nope",
			"nope:read",
			"doc",
			"doc:read:x",
			"*:read",
			"toString:*",
			"org:read",
		];
		const rules = written.map((permission) => allow(X, { permission }));
		expect(findings(document([], { roles: { a: { scope: "doc", rules } } }))).toEqual(
			written.map((_, index) => ["INVALID_NAME", `/roles/a/rules/${index}/permission`]),
		);
		expect(findings(document([allow(X, { fields: ["a.*", "a..b", "**", "a.*"] })]))).toEqual(
			only("INVALID_NAME", "/roles/a/rules/0/fields/1"),
		);
		// Like Core, a repeated field is accepted.
		expect(findings(document([allow(X, { fields: ["a", "a"] })]))).toEqual([]);
	});

	describe("`where`", () => {
		const WHERE = only("INVALID_SHAPE", "/roles/a/rules/0/where");
		const legacy = { fact: "context.x", operator: "equals", value: true };
		const pending = { op: "not", args: [X] };
		test.each<[string, Fields]>([
			["alone", { where: legacy }],
			["beside a typed condition", { where: legacy, when: X }],
			["beside a condition that is not implemented", { where: legacy, when: pending }],
			["beside a malformed condition", { where: legacy, when: 1 }],
			["as null", { where: null }],
			["as a number", { where: 1 }],
			["as a list", { where: [] }],
			["as nonsense", { where: { nonsense: 1 } }],
		])("%s is no part of the format", (_title, rest) => {
			const result = compilePolicyV2(document([allow(undefined, rest)]));
			expect(findings(document([allow(undefined, rest)]))).toEqual(WHERE);
			expect(result).toEqual({
				ok: false,
				diagnostics: [
					{
						code: "INVALID_SHAPE",
						source: "/roles/a/rules/0/where",
						use: "/roles/a/rules/0/where",
						message:
							"`where` is not part of the typed policy format. Write the rule's condition as `when`.",
					},
				],
				truncated: false,
			});
		});

		test("a 1.x condition under `when` is malformed", () => {
			expect(when(legacy)).toEqual(only("INVALID_SHAPE", WHEN));
			expect(when({ all: [legacy] })).toEqual(only("INVALID_SHAPE", WHEN));
		});
	});

	describe("conditions", () => {
		const optional = field("bool", { required: false });
		const nested = (record: Fields, rest: Fields = {}) => field({ record }, rest);
		const scope = schema({
			subject: { s: BOOL },
			context: {
				x: BOOL,
				optional,
				nullable: field("bool", { nullable: true }),
				count: field("int"),
				list: field({ array: "bool" }),
				rec: nested({ flag: BOOL, optional, n: field("int") }),
				maybe: nested({ flag: BOOL, n: field("int") }, { required: false }),
				empty: nested({ flag: BOOL }, { nullable: true }),
				type: BOOL,
			},
		});
		const read = (fact: string) => findings(document([allow({ fact })], { schema: scope }));

		test("a condition is one declared bool that is always there", () => {
			for (const fact of [
				"context.x",
				"subject.s",
				"resource.y",
				"context.rec.flag",
				"context.type",
			])
				expect(read(fact)).toEqual([]);
			const handle = open(
				document([allow({ fact: "context.rec.flag" })], {
					schema: schema({ context: { rec: nested({ flag: BOOL }) } }),
				}),
			);
			for (const [flag, code] of [
				[true, "ALLOWED"],
				[false, "NOT_GRANTED"],
			] as const)
				expect(codeOf(handle.check(request({ context: { rec: { flag } } })))).toBe(code);
		});

		test("one that may be absent or null is not implemented, at any depth", () => {
			for (const fact of ["optional", "nullable", "rec.optional", "maybe.flag", "empty.flag"])
				expect(read(`context.${fact}`)).toEqual(only("UNIMPLEMENTED_CONSTRUCT", WHEN));
		});

		test("any other declared type is a mismatch", () => {
			for (const fact of [
				"context.count",
				"context.list",
				"context.rec",
				"context.maybe.n",
				"subject.type",
				"subject.id",
				"resource.type",
				"resource.id",
			])
				expect(read(fact)).toEqual(only("TYPE_MISMATCH", WHEN));
		});

		test("an undeclared or unsafe path is no name", () => {
			for (const fact of [
				"context.nope",
				"context.x.y",
				"context.list.0",
				"context.rec.nope",
				"context.id",
				"subject.id.x",
				"subject.x",
				"context",
				"x",
				"",
				"other.x",
				"context.__proto__",
				"context.constructor",
				"context.toString",
				"context..x",
			])
				expect(read(fact)).toEqual(only("INVALID_NAME", `${WHEN}/fact`));
		});
	});

	describe("expressions that are not implemented", () => {
		const INT = { type: "int", lit: 1 };
		const months = (mode: unknown) => ({ op: "addMonths", args: [X, INT, mode] });
		const { constructs } = handleOf(document()).constructs;
		const operators = constructs.filter(({ kind }) => kind === "operator").map(({ name }) => name);
		const binders = ["some", "every", "noneWhere", "map", "filter"];
		const three = ["if", "addMonths"];
		const one = ["not", "exists", "isNull", "utcDate", "count", "sum", "min", "max"];
		const any = ["all", "any", "none"];
		const arity = (name: string) => (three.includes(name) ? 3 : one.includes(name) ? 1 : 2);

		test("every operator is recognized with its own number of arguments", () => {
			expect(operators).toHaveLength(41);
			for (const op of operators) {
				if (binders.includes(op)) {
					expect(when({ op, items: X, as: "i", body: { var: "i" } })).toEqual(
						only("UNIMPLEMENTED_CONSTRUCT", WHEN),
					);
					expect(when({ op, args: [X] })).toEqual(only("INVALID_SHAPE", WHEN));
					continue;
				}
				for (const count of [0, 1, 2, 3, 4]) {
					const accepted = any.includes(op) ? count > 0 : count === arity(op);
					expect(when({ op, args: Array(count).fill(INT) }), `${op} ${count}`).toEqual(
						accepted
							? only("UNIMPLEMENTED_CONSTRUCT", WHEN)
							: only("INVALID_SHAPE", `${WHEN}/args`),
					);
				}
				expect(when({ op, items: X, as: "i", body: X })).toEqual(only("INVALID_SHAPE", WHEN));
			}
		});

		test.each<[unknown]>([
			[INT],
			[{ var: "v" }],
			[{ call: "f", args: [] }],
			[{ let: "v", value: X, body: { var: "v" } }],
			[{ get: "a", from: { var: "v" } }],
			[months("reject")],
			[months("constrain")],
			[months({ type: "string", lit: "reject" })],
			// Inside, only the structure is checked, and only the outermost construct is reported.
			[{ op: "not", args: [{ op: "not", args: [{ fact: "context.nope" }] }] }],
			[{ type: { record: { d: field("date") } }, lit: null }],
		])("%j is recognized", (value) => {
			expect(when(value)).toEqual(only("UNIMPLEMENTED_CONSTRUCT", WHEN));
		});

		test.each<[unknown, Finding]>([
			// Three malformed leaves from the condition grammar in their typed form.
			[{ op: "equals", args: [X, { type: "int" }] }, ["INVALID_SHAPE", `${WHEN}/args/1`]],
			[
				{ op: "equals", args: [X, { type: { array: "int" }, lit: Array(129).fill(1) }] },
				["LIMIT_EXCEEDED", `${WHEN}/args/1/lit`],
			],
			[{ op: "equals", args: [{ ...X, extra: 1 }, INT] }, ["INVALID_SHAPE", `${WHEN}/args/0`]],
			[{ op: "xor", args: [X] }, ["INVALID_SHAPE", WHEN]],
			[{ op: "toString", args: [X] }, ["INVALID_SHAPE", WHEN]],
			[{ op: 1, args: [X] }, ["INVALID_SHAPE", WHEN]],
			[{ op: ["not"], args: [X] }, ["INVALID_SHAPE", WHEN]],
			[{ op: ["map"], items: X, as: "i", body: X }, ["INVALID_SHAPE", WHEN]],
			[{ op: "xor", items: X, as: "i", body: X }, ["INVALID_SHAPE", WHEN]],
			[{ op: "not", args: {} }, ["INVALID_SHAPE", `${WHEN}/args`]],
			[months("later"), ["INVALID_SHAPE", `${WHEN}/args/2`]],
			[months({ invalid: 1 }), ["INVALID_SHAPE", `${WHEN}/args/2`]],
			[{ op: "if", args: [X, X, "reject"] }, ["INVALID_SHAPE", `${WHEN}/args/2`]],
			[{ type: "number", lit: 1 }, ["INVALID_SHAPE", `${WHEN}/type`]],
			[{ type: "int", lit: Number.NaN }, ["INVALID_SHAPE", `${WHEN}/lit`]],
			[{ type: "int", lit: undefined }, ["INVALID_SHAPE", `${WHEN}/lit`]],
			[{ type: "int", lit: { "a.b": 1, "a b": 1 } }, ["INVALID_NAME", `${WHEN}/lit/a b`]],
			[{ var: "a.b" }, ["INVALID_NAME", `${WHEN}/var`]],
			[{ var: 1 }, ["INVALID_SHAPE", `${WHEN}/var`]],
			[{ fact: "x".repeat(513) }, ["LIMIT_EXCEEDED", `${WHEN}/fact`]],
			[{ call: "__proto__", args: [] }, ["INVALID_NAME", `${WHEN}/call`]],
			[{ let: "v", value: 1, body: X }, ["INVALID_SHAPE", `${WHEN}/value`]],
			[{ get: "a", from: {} }, ["INVALID_SHAPE", `${WHEN}/from`]],
			[true, ["INVALID_SHAPE", WHEN]],
		])("%j is malformed", (value, expected) => {
			expect(when(value)).toEqual([expected]);
		});

		test("a literal has Core's runtime limits", () => {
			const nest = (depth: number): unknown => (depth === 0 ? 1 : [nest(depth - 1)]);
			const literal = (lit: unknown) => when({ type: "int", lit });
			const keys = (count: number) =>
				Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, 1]));
			const pending = only("UNIMPLEMENTED_CONSTRUCT", WHEN);
			expect(literal(nest(16))).toEqual(pending);
			expect(literal(nest(17))).toEqual(only("LIMIT_EXCEEDED", `${WHEN}/lit${"/0".repeat(17)}`));
			expect(literal(keys(64))).toEqual(pending);
			expect(literal(keys(65))).toEqual(only("LIMIT_EXCEEDED", `${WHEN}/lit`));
			// One node for the list, 8 for its lists and 127 in each: 1,025.
			const rows = Array.from({ length: 8 }, () => Array(127).fill(null));
			expect(literal(rows.with(7, Array(126).fill(null)))).toEqual(pending);
			expect(literal(rows)).toEqual(only("LIMIT_EXCEEDED", `${WHEN}/lit/7/126`));
			expect(literal([...rows, 1, 2])).toEqual(only("LIMIT_EXCEEDED", `${WHEN}/lit/7/126`));
		});

		test("nothing in a literal is a fact, unlike in a 1.x policy", () => {
			const operands: unknown[] = [
				{ fact: "context.x", extra: 1 },
				{ fact: 1 },
				{ a: { fact: "context.x" } },
				[{ fact: "context.x" }],
			];
			const core = (value: unknown) => () =>
				definePolicy({
					resources: { doc: { actions: ["read"] } },
					roles: {
						a: {
							scope: "doc",
							rules: [
								{
									effect: "allow",
									permission: "doc:read",
									where: { fact: "context.x", operator: "equals", value },
								},
							],
						},
					},
				} as never);
			for (const operand of operands) {
				expect(core(operand)).toThrow(/fact/);
				const typed = { type: { record: {} }, lit: operand };
				expect(when({ op: "equals", args: [X, typed] })).toEqual(
					only("UNIMPLEMENTED_CONSTRUCT", WHEN),
				);
				expect(when({ op: "equals", args: [X, operand] })).toEqual([
					["INVALID_SHAPE", expect.stringContaining(`${WHEN}/args/1`)],
				]);
			}
			// Core takes a whole reference as an operand, and data without the key, as before.
			for (const value of [{ fact: "context.y" }, { add: [1, 2] }])
				expect(core(value)).not.toThrow();
		});
	});

	describe("other constructs that are not implemented", () => {
		const body = { fact: "context.x" };
		test("are refused where they are written", () => {
			const params = [{ name: "p", type: "int" }];
			expect(
				findings(
					document(
						[
							allow(undefined, { permission: { set: "s" } }),
							allow(X, { output: { labels: ["a"], obligations: [] } }),
						],
						{
							definitions: {
								f: { params, result: "bool", body },
								g: { params: [], result: "date", body },
							},
							permissionSets: { s: ["doc:read", "doc:edit"] },
							schema: schema({
								subject: { at: field("instant") },
								context: { x: BOOL, days: field({ array: { record: { d: field("date") } } }) },
							}),
						},
					),
				),
			).toEqual(
				[
					"/definitions",
					"/permissionSets",
					"/roles/a/rules/0/permission",
					"/roles/a/rules/1/output",
					"/schema/context/days/type/array/record/d/type",
					"/schema/subject/at/type",
				].map((pointer) => ["UNIMPLEMENTED_CONSTRUCT", pointer]),
			);
			expect(findings(document([allow()], { permissionSets: {} }))).toEqual([]);
		});

		test("are checked for names and shape first", () => {
			const definition = (rest: Fields) =>
				findings(
					document([], { definitions: { f: { params: [], result: "bool", body, ...rest } } }),
				);
			expect(definition({ params: [{ name: "a.b", type: "int" }] })).toEqual(
				only("INVALID_NAME", "/definitions/f/params/0/name"),
			);
			expect(definition({ result: "number" })).toEqual(
				only("INVALID_SHAPE", "/definitions/f/result"),
			);
			expect(definition({ body: 1 })).toEqual(only("INVALID_SHAPE", "/definitions/f/body"));
			expect(
				findings(
					document([allow(X, { permission: { set: "toString" } })], {
						definitions: { "a.b": { params: [], result: "bool", body } },
						permissionSets: { "a.b": ["doc:read"] },
					}),
				),
			).toEqual([
				["INVALID_NAME", "/definitions/a.b"],
				["INVALID_NAME", "/permissionSets/a.b"],
				["INVALID_NAME", "/roles/a/rules/0/permission/set"],
			]);
			expect(
				findings(
					document([allow(X, { permission: { set: "toString" } })], {
						permissionSets: { s: ["doc:*", "doc:read", "doc:nope"] },
					}),
				),
			).toEqual([
				["INVALID_NAME", "/permissionSets/s/0"],
				["INVALID_NAME", "/permissionSets/s/2"],
				["INVALID_NAME", "/roles/a/rules/0/permission/set"],
			]);
		});
	});

	test("only the earliest phase is reported", () => {
		const pending = { op: "not", args: [X] };
		const mistyped = allow({ fact: "resource.id" });
		const cyclic = { a: { scope: "org", inherits: ["a"], rules: [mistyped, allow(pending)] } };
		expect(findings(document([], { roles: cyclic }))).toEqual(
			only("CYCLIC_REFERENCE", "/roles/a/inherits"),
		);
		expect(findings(document([mistyped, allow(pending)]))).toEqual(only("TYPE_MISMATCH", WHEN));
		expect(findings(document([allow(pending), { ...allow(), extra: 1 }]))).toEqual(
			only("INVALID_SHAPE", "/roles/a/rules/1/extra"),
		);
	});

	describe("every pair of stages", () => {
		type Doc = Record<
			"schema" | "resources" | "roles" | "definitions" | "permissionSets" | "context",
			Record<string, unknown>
		> & { version: unknown };
		type Fault = readonly [title: string, stage: number, add: (doc: Doc) => void, Finding[]];
		const numbered = (length: number, name: string, item: (index: number) => unknown) =>
			Object.fromEntries(
				Array.from({ length }, (_, index) => [
					`${name}${String(index).padStart(2, "0")}`,
					item(index),
				]),
			);
		/** One rule in a role of its own. */
		const rule =
			(role: string, value: unknown) =>
			({ roles }: Doc) => {
				roles[role] = { scope: "org", rules: [value] };
			};
		const context =
			(name: string, declaration: unknown) =>
			({ context: declarations }: Doc) => {
				declarations[name] = declaration;
			};
		const many = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`k${index}`, BOOL]));
		const loop: { record: Fields } = { record: {} };
		loop.record.self = field(loop);
		const at = (role: string, rest = "") => `/roles/${role}/rules/0${rest}`;
		const set = { set: "s" };

		const faults: Fault[] = [
			[
				"the version",
				1,
				(doc) => {
					doc.version = 3;
				},
				only("INVALID_VERSION", ""),
			],
			[
				"a role without rules",
				2,
				({ roles }) => {
					roles.shape = { scope: "org" };
				},
				only("INVALID_SHAPE", "/roles/shape"),
			],
			[
				"`where`",
				2,
				rule("legacy", allow(X, { where: 1 })),
				only("INVALID_SHAPE", at("legacy", "/where")),
			],
			[
				"too many fields",
				2,
				rule("wide", allow(X, { fields: Array(65).fill("a") })),
				only("LIMIT_EXCEEDED", at("wide", "/fields")),
			],
			[
				"a long chain of parents",
				2,
				({ resources, schema: { resources: maps } }) => {
					Object.assign(
						resources,
						numbered(18, "n", (index) => ({
							actions: ["read"],
							...(index > 0 && { parent: `n${String(index - 1).padStart(2, "0")}` }),
						})),
					);
					Object.assign(
						maps as Fields,
						numbered(18, "n", () => ({})),
					);
				},
				only("LIMIT_EXCEEDED", "/resources/n17/parent"),
			],
			[
				"a resource that is its own parent",
				2,
				({ resources, schema: { resources: maps } }) => {
					resources.loop = { parent: "loop", actions: ["read"] };
					(maps as Fields).loop = {};
				},
				only("CYCLIC_REFERENCE", "/resources/loop/parent"),
			],
			[
				"a role that inherits itself",
				2,
				({ roles }) => {
					roles.loop = { scope: "org", inherits: ["loop"], rules: [] };
				},
				only("CYCLIC_REFERENCE", "/roles/loop/inherits"),
			],
			[
				"a limit in a declaration without its flags",
				2,
				context("wide", { type: { record: many } }),
				only("LIMIT_EXCEEDED", "/schema/context/wide/type/record"),
			],
			[
				"a cycle in a declaration with a wrong key",
				2,
				context("loop", { ...field(loop), extra: 1 }),
				only("CYCLIC_REFERENCE", "/schema/context/loop/type/record/self/type"),
			],
			[
				"a limit in a type of two forms",
				2,
				context("forms", field({ array: { record: many }, record: {} })),
				only("LIMIT_EXCEEDED", "/schema/context/forms/type/array/record"),
			],
			[
				"a limit beside a symbol key",
				2,
				context("symbol", field({ record: { a: field({ record: many }), [Symbol("s")]: 1 } })),
				only("LIMIT_EXCEEDED", "/schema/context/symbol/type/record/a/type/record"),
			],
			[
				"a limit in declarations for an action without the others",
				2,
				({ schema: scope }) => {
					scope.actions = { "doc:edit": { context: many } };
				},
				only("LIMIT_EXCEEDED", "/schema/actions/doc:edit/context"),
			],
			// Three limits on the whole policy. Only the first one is reported.
			[
				"the rules of all roles",
				2,
				({ roles }) =>
					Object.assign(
						roles,
						numbered(16, "zz", () => ({ scope: "org", rules: Array(256).fill(allow()) })),
					),
				only("LIMIT_EXCEEDED", "/roles/zz15"),
			],
			[
				"the inherited rules of all roles",
				2,
				({ roles }) =>
					Object.assign(
						roles,
						numbered(65, "zz", (index) => ({
							scope: "org",
							rules: Array(8).fill(allow()),
							inherits: index === 0 ? [] : [`zz${String(index - 1).padStart(2, "0")}`],
						})),
					),
				only("LIMIT_EXCEEDED", "/roles/zz63"),
			],
			[
				"the compiled size",
				2,
				({ roles }) =>
					Object.assign(
						roles,
						numbered(15, "zz", () => ({
							scope: "org",
							rules: Array(256).fill(allow(X, { fields: ["a"] })),
						})),
					),
				only("LIMIT_EXCEEDED", "/roles"),
			],
			[
				"a type",
				3,
				context("number", field("number")),
				only("INVALID_SCHEMA", "/schema/context/number/type"),
			],
			[
				"a declaration without a flag",
				3,
				context("flag", { type: "bool", required: true }),
				only("INVALID_SCHEMA", "/schema/context/flag"),
			],
			[
				"a resource without a map",
				3,
				({ resources }) => {
					resources.bare = { actions: ["read"] };
				},
				only("INVALID_SCHEMA", "/schema/resources"),
			],
			["a declared name", 3, context("a.b", BOOL), only("INVALID_NAME", "/schema/context/a.b")],
			[
				"a role's name",
				3,
				({ roles }) => {
					roles["x:y"] = { scope: "org", rules: [] };
				},
				only("INVALID_NAME", "/roles/x:y"),
			],
			[
				"an unsafe fact",
				3,
				rule("unsafe", allow({ fact: "bad" })),
				only("INVALID_NAME", at("unsafe", "/when/fact")),
			],
			[
				"an undeclared fact",
				3,
				rule("undeclared", allow({ fact: "context.nope" })),
				only("INVALID_NAME", at("undeclared", "/when/fact")),
			],
			[
				"an undeclared permission",
				3,
				rule("unknown", allow(X, { permission: "doc:nope" })),
				only("INVALID_NAME", at("unknown", "/permission")),
			],
			[
				"a mistyped condition",
				3,
				rule("typed", allow({ fact: "resource.id" })),
				only("TYPE_MISMATCH", at("typed", "/when")),
			],
			[
				"an undeclared fact beside a permission set",
				3,
				rule("setfact", allow({ fact: "context.nope" }, { permission: set })),
				only("INVALID_NAME", at("setfact", "/when/fact")),
			],
			[
				"a mistyped condition beside a permission set",
				3,
				rule("settype", allow({ fact: "resource.id" }, { permission: set })),
				only("TYPE_MISMATCH", at("settype", "/when")),
			],
			[
				"a definition's name",
				3,
				({ definitions }) => {
					definitions["a.b"] = { params: [], result: "bool", body: X };
				},
				only("INVALID_NAME", "/definitions/a.b"),
			],
			[
				"a date",
				4,
				context("date", field("date")),
				only("UNIMPLEMENTED_CONSTRUCT", "/schema/context/date/type"),
			],
			[
				"an operator",
				4,
				rule("pending", allow({ op: "not", args: [X] })),
				only("UNIMPLEMENTED_CONSTRUCT", at("pending", "/when")),
			],
			[
				"an annotation",
				4,
				rule("output", allow(X, { output: { labels: [], obligations: [] } })),
				only("UNIMPLEMENTED_CONSTRUCT", at("output", "/output")),
			],
			[
				"a permission set",
				4,
				rule("set", allow(X, { permission: set })),
				only("UNIMPLEMENTED_CONSTRUCT", at("set", "/permission")),
			],
			[
				"a definition",
				4,
				({ definitions }) => {
					definitions.f = { params: [], result: "bool", body: X };
				},
				only("UNIMPLEMENTED_CONSTRUCT", "/definitions"),
			],
		];
		/** A valid document with one rule, unless the set every document may use is counted. */
		const withFaults = (...added: Fault[]) => {
			const contextMap: Fields = { x: BOOL };
			const scope = schema({ context: contextMap });
			const doc = {
				...document([allow(X)], { schema: scope, permissionSets: { s: ["doc:read"] } }),
				context: contextMap,
			} as unknown as Doc;
			for (const [, , add] of added) add(doc);
			const { context: _context, ...input } = doc;
			return findings(input);
		};
		const sets: Finding = ["UNIMPLEMENTED_CONSTRUCT", "/permissionSets"];
		/** By pointer. No pointer here needs more than a comparison of the texts. */
		const expected = (...added: Fault[]) => {
			const stage = Math.min(4, ...added.map(([, value]) => value));
			const all = added.flatMap(([, value, , found]) => (value === stage ? found : []));
			return [...all, ...(stage === 4 ? [sets] : [])].sort(([, a], [, b]) => (a < b ? -1 : 1));
		};
		const whole = [
			"the rules of all roles",
			"the inherited rules of all roles",
			"the compiled size",
		];

		test.each(faults.map((fault, index) => [fault[0], index] as const))("%s", (_title, index) => {
			const first = faults[index] as Fault;
			expect(withFaults(first)).toEqual(expected(first));
			for (const second of faults.slice(index + 1)) {
				if (whole.includes(first[0]) && whole.includes(second[0])) continue;
				expect(withFaults(first, second), second[0]).toEqual(expected(first, second));
			}
		});

		test("the version comes before the number and the kind of the document's keys", () => {
			const keys = numbered(200, "k", () => 1);
			for (const rest of [keys, { [Symbol("s")]: 1 }]) {
				expect(findings(document([], { ...rest, version: 3 }))).toEqual(
					only("INVALID_VERSION", ""),
				);
				expect(findings(document([], rest))).toEqual([
					[rest === keys ? "LIMIT_EXCEEDED" : "INVALID_SHAPE", ""],
				]);
			}
		});
	});

	test("a malformed part of the schema is reported once, not again for each fact it may declare", () => {
		const reads = (facts: string[], rest: Fields) =>
			findings(
				document(
					facts.map((fact) => allow({ fact })),
					rest,
				),
			);
		const inContext = (value: unknown) => ({ schema: schema({ context: value }) });
		expect(reads(["context.x.y"], inContext({ x: field("number") }))).toEqual(
			only("INVALID_SCHEMA", "/schema/context/x/type"),
		);
		expect(reads(["context.x", "context.x.y"], inContext({ x: 1 }))).toEqual(
			only("INVALID_SCHEMA", "/schema/context/x"),
		);
		expect(reads(["context.x"], inContext(1))).toEqual(only("INVALID_SCHEMA", "/schema/context"));
		expect(reads(["context.x.y"], inContext({ x: field({ record: 1 }) }))).toEqual(
			only("INVALID_SCHEMA", "/schema/context/x/type/record"),
		);
		expect(reads(["context.x"], inContext({ x: field({ array: "bool", record: {} }) }))).toEqual(
			only("INVALID_SCHEMA", "/schema/context/x/type"),
		);
		const { subject: _, ...partial } = schema();
		expect(reads(["subject.x"], { schema: partial })).toEqual(only("INVALID_SCHEMA", "/schema"));
		expect(reads(["context.x", "resource.y"], { schema: 1 })).toEqual(
			only("INVALID_SCHEMA", "/schema"),
		);
		expect(reads(["resource.y"], { schema: schema({ resources: 1 }) })).toEqual(
			only("INVALID_SCHEMA", "/schema/resources"),
		);
		expect(reads(["resource.y"], { schema: schema({ resources: { org: {}, doc: 1 } }) })).toEqual(
			only("INVALID_SCHEMA", "/schema/resources/doc"),
		);
		for (const [actions, pointer] of [
			[1, "/schema/actions"],
			[{ "doc:read": 1 }, "/schema/actions/doc:read"],
			[{ "doc:read": { subject: {}, resource: {} } }, "/schema/actions/doc:read"],
		] as const)
			expect(reads(["context.added", "context.x"], { schema: schema({ actions }) })).toEqual(
				only("INVALID_SCHEMA", pointer),
			);
		// What cannot be declared there is still reported, and so is a type that was read.
		expect(
			reads(["context.nope", "context.x.y", "context.count"], {
				schema: schema({
					context: { x: BOOL, bad: 1, count: { type: "int", required: true } },
				}),
			}),
		).toEqual([
			["INVALID_NAME", "/roles/a/rules/0/when/fact"],
			["INVALID_NAME", "/roles/a/rules/1/when/fact"],
			["TYPE_MISMATCH", "/roles/a/rules/2/when"],
			["INVALID_SCHEMA", "/schema/context/bad"],
			["INVALID_SCHEMA", "/schema/context/count"],
		]);
		// Beside a permission set too.
		expect(
			findings(
				document([allow({ fact: "context.x" }, { permission: { set: "s" } })], {
					...inContext({ x: field("number") }),
					permissionSets: { s: ["doc:read"] },
				}),
			),
		).toEqual(only("INVALID_SCHEMA", "/schema/context/x/type"));
	});

	test("a condition beside a permission set needs only one permission that can have it", () => {
		const added = { subject: {}, context: { z: BOOL }, resource: {} };
		const of = (fact: string) =>
			findings(
				document([allow({ fact }, { permission: { set: "s" } })], {
					permissionSets: { s: ["doc:read", "doc:edit"] },
					schema: schema({ actions: { "doc:edit": added } }),
				}),
			);
		expect(of("context.z")).toEqual([
			["UNIMPLEMENTED_CONSTRUCT", "/permissionSets"],
			["UNIMPLEMENTED_CONSTRUCT", "/roles/a/rules/0/permission"],
		]);
		expect(of("context.nope")).toEqual(only("INVALID_NAME", "/roles/a/rules/0/when/fact"));
	});

	test("a property that is not enumerable is no part of the document", () => {
		const hidden = (value: Fields, key: string) =>
			Object.defineProperty({ ...value }, key, { enumerable: false });
		expect(findings(document([hidden(allow(X), "when")]))).toEqual(only("INVALID_SHAPE", WHEN));
		expect(findings(document([hidden(allow(X), "effect")]))).toEqual(
			only("INVALID_SHAPE", "/roles/a/rules/0/effect"),
		);
		expect(findings(document([], { schema: hidden(schema(), "context") }))).toEqual(
			only("INVALID_SCHEMA", "/schema/context"),
		);
		expect(findings(hidden(document(), "roles"))).toEqual(only("INVALID_SHAPE", "/roles"));
		expect(findings(hidden(document(), "version"))).toEqual(only("INVALID_VERSION", ""));
	});

	test("cycles", () => {
		const args: unknown[] = [];
		args.push({ op: "all", args });
		expect(when({ op: "all", args })).toEqual(only("CYCLIC_REFERENCE", `${WHEN}/args/0/args`));
		const lit: unknown[] = [];
		lit.push(lit);
		expect(when({ type: "int", lit })).toEqual(only("CYCLIC_REFERENCE", `${WHEN}/lit/0`));
		// The same object twice is no cycle.
		expect(when({ op: "all", args: [X, X] })).toEqual(only("UNIMPLEMENTED_CONSTRUCT", WHEN));

		const role = (...inherits: string[]) => ({ scope: "org", inherits, rules: [] });
		const loop = { a: role("b"), b: role("c"), c: role("b"), d: role() };
		expect(findings(document([], { roles: loop }))).toEqual([
			["CYCLIC_REFERENCE", "/roles/b/inherits"],
			["CYCLIC_REFERENCE", "/roles/c/inherits"],
		]);
		expect(findings(document([], { roles: { a: role("b"), b: role("c"), c: role("a") } }))).toEqual(
			["a", "b", "c"].map((name) => ["CYCLIC_REFERENCE", `/roles/${name}/inherits`]),
		);
		const resources = {
			org: { actions: ["read"] },
			doc: { parent: "x", actions: ["read"] },
			x: { parent: "y", actions: ["read"] },
			y: { parent: "x", actions: ["read"] },
		};
		const maps = schema({ resources: { org: {}, doc: {}, x: {}, y: {} } });
		expect(findings(document([], { resources, schema: maps }))).toEqual([
			["CYCLIC_REFERENCE", "/resources/x/parent"],
			["CYCLIC_REFERENCE", "/resources/y/parent"],
		]);
	});

	test("counts and sizes", () => {
		const count = <T>(length: number, item: (index: number) => T) =>
			Object.fromEntries(Array.from({ length }, (_, index) => [`n${index}`, item(index)]));
		expect(findings(document(Array(256).fill(allow())))).toEqual([]);
		expect(findings(document(Array(257).fill(allow())))).toEqual(
			only("LIMIT_EXCEEDED", "/roles/a/rules"),
		);
		expect(findings(document([allow(X, { permission: "x".repeat(513) })]))).toEqual(
			only("LIMIT_EXCEEDED", "/roles/a/rules/0/permission"),
		);
		expect(findings(document([], { ["x".repeat(513)]: 1 }))).toEqual(only("LIMIT_EXCEEDED", ""));
		const empty = { scope: "org", rules: [] };
		expect(findings(document([], { roles: count(128, () => empty) }))).toEqual([]);
		expect(findings(document([], { roles: count(129, () => empty) }))).toEqual(
			only("LIMIT_EXCEEDED", "/roles"),
		);

		const chain = (length: number) => {
			const resources = count(length, (index) => ({
				actions: ["read"],
				...(index > 0 && { parent: `n${index - 1}` }),
			}));
			return document([], {
				resources,
				schema: schema({ resources: count(length, () => ({})) }),
				roles: { a: { scope: "n0", rules: [] } },
			});
		};
		expect(findings(chain(17))).toEqual([]);
		expect(findings(chain(18))).toEqual(only("LIMIT_EXCEEDED", "/resources/n17/parent"));
	});

	test("definitions and permission sets", () => {
		const count = (length: number, item: unknown) =>
			Object.fromEntries(Array.from({ length }, (_, index) => [`n${index}`, item]));
		const definition = { params: [], result: "bool", body: X };
		for (const [key, item] of [
			["definitions", definition],
			["permissionSets", ["doc:read"]],
		] as const) {
			for (const length of [127, 128])
				expect(findings(document([], { [key]: count(length, item) }))).toEqual(
					only("UNIMPLEMENTED_CONSTRUCT", `/${key}`),
				);
			expect(findings(document([], { [key]: count(129, item) }))).toEqual(
				only("LIMIT_EXCEEDED", `/${key}`),
			);
		}
		const actions = Array.from({ length: 65 }, (_, index) => `n${index}`);
		const withSet = (length: number) =>
			findings(
				document([], {
					resources: { org: { actions: ["read"] }, doc: { parent: "org", actions } },
					permissionSets: { s: actions.slice(0, length).map((action) => `doc:${action}`) },
				}),
			);
		for (const length of [63, 64])
			expect(withSet(length)).toEqual(only("UNIMPLEMENTED_CONSTRUCT", "/permissionSets"));
		expect(withSet(65)).toEqual(only("LIMIT_EXCEEDED", "/permissionSets/s"));
	});

	test("the limits on a whole policy are Core's own, to the last value", () => {
		/** The same policy for Core, which also counts what stands in for a condition. */
		const core = ({ resources, roles }: Fields) => {
			const where = { fact: "context.x", operator: "equals", value: true };
			return {
				resources,
				roles: Object.fromEntries(
					Object.entries(roles as Record<string, any>).map(([name, role]) => [
						name,
						{
							inherits: [],
							...role,
							rules: role.rules.map(({ when: condition, ...rest }: Fields) => ({
								...rest,
								...(condition !== undefined && { where }),
							})),
						},
					]),
				),
			};
		};
		const agree = (value: Fields, pointer?: string) => {
			const input = document([], { roles: value });
			expect(findings(input)).toEqual(pointer === undefined ? [] : only("LIMIT_EXCEEDED", pointer));
			const compile = expect(() => compileCorePolicy(core(input)));
			if (pointer === undefined) compile.not.toThrow();
			else compile.toThrow(/maximum size|too many rules|compiled complexity/);
		};
		const role = (rules: unknown[], ...inherits: string[]) => ({ scope: "org", inherits, rules });
		const heirs = Object.fromEntries(
			Array.from({ length: 63 }, (_, index) => [`b${index}`, role([], "a")]),
		);
		// 256 rules in 64 roles are 16,384.
		const base = { a: role(Array(256).fill(allow())), ...heirs };
		agree(base);
		agree({ ...base, z: role([allow()]) }, "/roles/z");

		// 11 values for the resources and the policy, 4 for each role, and for a rule 7 with its
		// condition, 3 without, and 2 or more for its fields.
		const rules = (length: number, fields: number) =>
			Array(length).fill(allow(X, { fields: Array(fields).fill("a") }));
		const full = Object.fromEntries(
			Array.from({ length: 14 }, (_, index) => [`a${index}`, role(rules(256, 1))]),
		);
		const rest = 32_768 - 11 - 14 * (4 + 256 * 9) - 4;
		const last = rest % 9;
		agree({ ...full, z: role([...rules(Math.floor(rest / 9) - 1, 1), ...rules(1, 1 + last)]) });
		agree(
			{ ...full, z: role([...rules(Math.floor(rest / 9) - 1, 1), ...rules(1, 2 + last)]) },
			"/roles",
		);
	});

	test("the last value of each budget", () => {
		const minimal = (roles: Record<string, unknown[]>, declared: Fields, inherits?: string[]) =>
			findings(
				document([], {
					resources: { doc: { actions: ["read", "write"] } },
					schema: { context: {}, subject: {}, resources: { doc: {} }, ...declared },
					roles: Object.fromEntries(
						Object.entries(roles).map(([name, rules]) => [
							name,
							{ scope: "doc", rules, ...(name === "z" && inherits && { inherits }) },
						]),
					),
				}),
			);
		const rules = (length: number, fields: number, when?: unknown) =>
			Array(length).fill(allow(when, { fields: Array(fields).fill("a") }));
		// The document's values are used up exactly when the subject's one declaration is reached.
		const written = { a: rules(256, 64), b: [...rules(225, 64), ...rules(1, 35)] };
		expect(minimal(written, {})).toEqual([]);
		expect(minimal(written, { subject: { s: BOOL } })).toEqual(
			only("LIMIT_EXCEEDED", "/schema/subject"),
		);

		// What Core counts is used up exactly, and then a role names one more.
		const full = {
			...Object.fromEntries(
				Array.from({ length: 14 }, (_, index) => [`a${index}`, rules(256, 1, X)]),
			),
			z: [...rules(48, 1, X), ...rules(1, 5, X)],
		};
		const context = { x: BOOL };
		expect(minimal(full, { context })).toEqual([]);
		expect(minimal(full, { context }, ["a0"])).toEqual(only("LIMIT_EXCEEDED", "/roles"));

		// A condition that is not implemented yet takes the same room.
		const pending = Array.from({ length: 15 }, (_, index) => [
			`a${index}`,
			rules(256, 1, { var: "v" }),
		]);
		expect(minimal(Object.fromEntries(pending), {})).toEqual(only("LIMIT_EXCEEDED", "/roles"));
	});

	test("Core's limits on the compiled rules", () => {
		const roles = (length: number, rules: unknown[], inherits = false) =>
			Object.fromEntries(
				Array.from({ length }, (_, index) => [
					`n${index}`,
					{ scope: "org", rules, ...(inherits && index > 0 && { inherits: [`n${index - 1}`] }) },
				]),
			);
		const of = (value: Fields) => findings(document([], { roles: value }));
		// 4,096 rules in all, and one more.
		expect(of(roles(16, Array(256).fill(allow())))).toEqual([]);
		expect(
			of({ ...roles(16, Array(256).fill(allow())), z: { scope: "org", rules: [allow()] } }),
		).toEqual(only("LIMIT_EXCEEDED", "/roles/z"));
		// A hundred roles, each with the rules of all before it.
		expect(of(roles(100, Array(4).fill(allow()), true))).toEqual([
			["LIMIT_EXCEEDED", expect.stringMatching(/^\/roles\/n\d+$/)],
		]);
		// The same rules fit without fields, and with them only until Core counts its own form.
		expect(of(roles(16, Array(256).fill(allow(X))))).toEqual([]);
		expect(of(roles(16, Array(256).fill(allow(X, { fields: ["a"] }))))).toEqual(
			only("LIMIT_EXCEEDED", "/roles"),
		);
		// The document itself is bounded too, and the rest of it is not opened.
		const wide = allow(X, { fields: Array(64).fill("a") });
		expect(of(roles(16, Array(256).fill(wide)))).toEqual([
			["LIMIT_EXCEEDED", "/roles"],
			["LIMIT_EXCEEDED", expect.stringMatching(/^\/roles\/n\d+\/rules\/\d+/)],
		]);
	});

	test("a refusal by Core of a checked program is a defect and is not renamed", () => {
		const { program: emitted } = program(document([allow(X)]));
		const [rule] = emitted.rules;
		const broken = { ...emitted, rules: [[...(rule ?? [])].with(3, "doc:nope")] };
		expect(() => lowerProgram(broken as never)).toThrow("rule permission is not declared");
	});

	test("nesting is bounded", () => {
		const nest = (depth: number): unknown =>
			depth === 0 ? X : { op: "not", args: [nest(depth - 1)] };
		expect(when(nest(24))).toEqual(only("UNIMPLEMENTED_CONSTRUCT", WHEN));
		expect(when(nest(25))).toEqual([["LIMIT_EXCEEDED", expect.stringContaining(WHEN)]]);
	});

	test("the first 64 diagnostics are listed in document order", () => {
		const bad = (count: number) =>
			compilePolicyV2(document(Array(count).fill(allow(X, { effect: "maybe" }))));
		const pointers = (result: CompilePolicyV2Result) =>
			result.ok ? [] : result.diagnostics.map(({ source }) => source);
		const expected = Array.from({ length: 64 }, (_, index) => `/roles/a/rules/${index}/effect`);
		expect(bad(64)).toHaveProperty("truncated", false);
		expect(pointers(bad(64))).toEqual(expected);
		expect(bad(65)).toHaveProperty("truncated", true);
		expect(pointers(bad(65))).toEqual(expected);
	});

	test("the first 64 are taken from everything wrong in the stage, wherever it was found", () => {
		const bad = (count: number, name: string) =>
			compilePolicyV2(
				document(Array(count).fill(allow(undefined, { permission: "doc:nope" })), {
					schema: schema({ context: { x: BOOL, [name]: BOOL } }),
				}),
			);
		const pointers = Array.from({ length: 64 }, (_, index) => `/roles/a/rules/${index}/permission`);
		const listed = (result: CompilePolicyV2Result) =>
			result.ok || [result.diagnostics.map(({ source }) => source), result.truncated];
		expect(listed(bad(64, "bad"))).toEqual([pointers, false]);
		expect(listed(bad(64, "bad.name"))).toEqual([pointers, true]);
		expect(listed(bad(1, "bad.name"))).toEqual([
			["/roles/a/rules/0/permission", "/schema/context/bad.name"],
			false,
		]);
	});

	test("key order changes neither the program nor the diagnostics", () => {
		const input = document([allow(X), allow(Y, { fields: ["b", "a"] })], {
			roles: {
				b: { scope: "org", inherits: ["a"], rules: [allow(Y)] },
				a: { scope: "org", rules: [allow(X), allow(Y, { fields: ["b", "a"] })] },
			},
		}) as Json;
		const [one, two] = [input, reverseKeys(input)].map((value) => {
			const { program: emitted, origins } = program(value);
			// Without sorting: the emitted order itself is the same.
			return JSON.stringify([emitted.rules, emitted.sites, origins]);
		});
		expect(two).toBe(one as string);
		const invoice = parse("invoice.json");
		expect(compilePolicyV2(reverseKeys(invoice))).toEqual(compilePolicyV2(invoice));
		expect(JSON.parse(one as string)[0]).toEqual([
			["a", 0, "allow", "doc:read", null, 0, null],
			["a", 1, "allow", "doc:read", ["b", "a"], 1, null],
			["b", 0, "allow", "doc:read", null, 2, null],
		]);
	});

	test("lone surrogates survive in the bytes and are escaped", () => {
		const found = new Findings();
		// No name may hold one, so only a pointer or a text can carry it.
		expect(captureDocument(document([], { "\ud800": 1 }), found)).toBeUndefined();
		const failure = found.failure();
		expect(failure.diagnostics[0]?.source).toBe("/\ud800");
		expect(encode(failure as unknown as Json)).toContain('"/\\ud800"');
	});

	test("no getter runs, and a proxy that throws is malformed", () => {
		let calls = 0;
		const accessors = (value: unknown): unknown => {
			if (value === null || typeof value !== "object") return value;
			const copy = Array.isArray(value) ? [] : {};
			for (const [key, item] of Object.entries(value))
				Object.defineProperty(copy, key, {
					enumerable: true,
					get: () => {
						calls++;
						return item;
					},
				});
			return copy;
		};
		const input = document([allow({ op: "all", args: [X, { type: "int", lit: { a: [1] } }] })], {
			definitions: { f: { params: [{ name: "p", type: "int" }], result: "bool", body: X } },
			permissionSets: { s: ["doc:read"] },
		});
		/** Replace each container in turn with one whose properties are all accessors. */
		const visit = (value: unknown, replace: (next: unknown) => unknown): void => {
			if (value === null || typeof value !== "object") return;
			if (Object.keys(value).length > 0) {
				const result = compilePolicyV2(replace(accessors(value)));
				expect(result.ok).toBe(false);
				if (!result.ok)
					for (const { code } of result.diagnostics)
						expect(["INVALID_VERSION", "INVALID_SHAPE", "INVALID_SCHEMA"]).toContain(code);
			}
			for (const [key, item] of Object.entries(value))
				visit(item, (next) =>
					replace(Array.isArray(value) ? value.with(Number(key), next) : { ...value, [key]: next }),
				);
		};
		visit(input, (next) => next);
		expect(calls).toBe(0);

		const { proxy, revoke } = Proxy.revocable([], {});
		revoke();
		expect(findings(proxy)).toEqual(only("INVALID_SHAPE", ""));
		expect(when(proxy)).toEqual(only("INVALID_SHAPE", WHEN));
		expect(when({ type: "int", lit: proxy })).toEqual(only("INVALID_SHAPE", `${WHEN}/lit`));
	});

	test("a value of the wrong form is not looked into, and no later phase meets it", () => {
		const effect = (value: unknown) => findings(document([allow(undefined, { effect: value })]));
		const refused = only("INVALID_SHAPE", "/roles/a/rules/0/effect");
		let calls = 0;
		const counted = {
			get x() {
				calls++;
				return 1;
			},
		};
		const throwing = {
			get x() {
				throw new Error("the getter ran");
			},
		};
		const cycle: Fields = {};
		cycle.link = cycle;
		for (const value of [counted, throwing, cycle]) expect(effect(value)).toEqual(refused);
		expect(calls).toBe(0);

		const input = document(
			[
				allow({ op: "all", args: [X, { type: { record: { r: BOOL } }, lit: { a: [1] } }] }),
				allow(X, { fields: ["f"], output: { labels: ["l"], obligations: ["o"] } }),
				allow(X, { permission: { set: "s" } }),
			],
			{
				definitions: { f: { params: [{ name: "p", type: "int" }], result: "bool", body: X } },
				permissionSets: { s: ["doc:read"] },
				resources: {
					org: { actions: ["read"] },
					doc: { parent: "org", recursive: true, actions: ["read", "edit"] },
				},
				schema: schema({
					actions: { "doc:read": { subject: {}, context: { z: BOOL }, resource: {} } },
				}),
			},
		);
		(input.roles as Fields).b = { scope: "org", inherits: ["a"], rules: [] };

		const objects = (value: unknown, found = new Set<unknown>()): Set<unknown> => {
			if (value === null || typeof value !== "object" || found.has(value)) return found;
			found.add(value);
			for (const { value: item } of Object.values(Object.getOwnPropertyDescriptors(value)))
				objects(item, found);
			return found;
		};
		let places = 0;
		/** Put `bad` in place of each value in turn, whatever its form. */
		const visit = (value: unknown, bad: unknown, replace: (next: unknown) => unknown): void => {
			const hostile = replace(bad);
			expect(compilePolicyV2(hostile).ok).toBe(false);
			const captured = objects(captureDocument(hostile, new Findings()));
			for (const own of objects(hostile)) expect(captured.has(own)).toBe(false);
			places++;
			if (value === null || typeof value !== "object") return;
			for (const [key, item] of Object.entries(value))
				visit(item, bad, (next) =>
					replace(Array.isArray(value) ? value.with(Number(key), next) : { ...value, [key]: next }),
				);
		};
		for (const bad of [counted, throwing, cycle, [cycle], [counted]])
			visit(input, bad, (next) => next);
		expect(places).toBeGreaterThan(400);
		expect(calls).toBe(0);
	});

	describe("a proxy", () => {
		/** `input` behind a proxy that throws the first time `trap` meets `key`. */
		const once = (
			input: Fields,
			trap: "getOwnPropertyDescriptor" | "getPrototypeOf",
			key?: string,
		) => {
			let failed = false;
			return new Proxy(input, {
				[trap]: (target: object, met?: string) => {
					if (!failed && met === key) {
						failed = true;
						throw new Error("once");
					}
					return trap === "getPrototypeOf"
						? Reflect.getPrototypeOf(target)
						: Reflect.getOwnPropertyDescriptor(target, met as string);
				},
			});
		};

		test("a header that cannot be read is not taken for a valid one", () => {
			for (const key of ["format", "version"])
				for (const input of [document(), document([], { [key]: 3 })])
					expect(findings(once(input, "getOwnPropertyDescriptor", key))).toEqual(
						only("INVALID_SHAPE", ""),
					);
			// A trap for the prototype gets no key.
			for (const input of [document(), document([], { version: 3 })])
				expect(findings(once(input, "getPrototypeOf"))).toEqual(only("INVALID_SHAPE", ""));
		});

		test("each property of the document is read once", () => {
			const reads: Record<string, number> = {};
			const input = document([allow(X)]);
			const counting = new Proxy(input, {
				getOwnPropertyDescriptor: (target, key) => {
					reads[String(key)] = (reads[String(key)] ?? 0) + 1;
					return Reflect.getOwnPropertyDescriptor(target, key);
				},
				get: () => {
					throw new Error("read other than through a descriptor");
				},
			});
			expect(compilePolicyV2(counting).ok).toBe(true);
			expect(reads).toEqual(Object.fromEntries(Object.keys(input).map((key) => [key, 1])));
		});

		test("the length that is checked is the length that is used", () => {
			let reads = 0;
			const rules = new Proxy([allow()], {
				getOwnPropertyDescriptor: (target, key) => {
					const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
					return key === "length" && descriptor && ++reads > 1
						? { ...descriptor, value: 300 }
						: descriptor;
				},
				get: () => {
					throw new Error("read other than through a descriptor");
				},
			});
			expect(findings(document(rules))).toEqual([]);
			expect(reads).toBe(1);
		});

		test("a length descriptor that is not a nonnegative integer is refused without coercion", () => {
			let calls = 0;
			const coercible = {
				get valueOf() {
					calls++;
					return () => (calls < 3 ? 1 : 300);
				},
			};
			for (const bad of [coercible, "1", 1.9, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
				const rules = new Proxy([allow()], {
					getOwnPropertyDescriptor: (target, key) =>
						key === "length"
							? { ...Reflect.getOwnPropertyDescriptor(target, key), value: bad }
							: Reflect.getOwnPropertyDescriptor(target, "0"),
				});
				expect(findings(document(rules))).toEqual([["INVALID_SHAPE", "/roles/a/rules"]]);
			}
			expect(calls).toBe(0);
		});
	});

	test("an inherited role that cannot be read is no role at all", () => {
		const role = (inherits: unknown[], rules: unknown[] = []) => ({
			scope: "org",
			inherits,
			rules,
		});
		const of = (roles: Fields) => findings(document([], { roles }));
		// A hole must not become the name "undefined", at any depth.
		for (const bad of [null, 12, undefined, {}]) {
			expect(of({ a: role([bad]), undefined: role(["a"]) })).toEqual(
				only("INVALID_SHAPE", "/roles/a/inherits/0"),
			);
			expect(
				of({ a: role(["b"]), b: role(["c", bad]), c: role([]), undefined: role(["a"]) }),
			).toEqual(only("INVALID_SHAPE", "/roles/b/inherits/1"));
		}
		expect(of({ b: role(["a", "a"]), a: role([]), undefined: role(["b"]) })).toEqual(
			only("INVALID_SHAPE", "/roles/b/inherits/1"),
		);
		// A role may have that name, and then it is one.
		expect(of({ a: role(["undefined"]), undefined: role(["a"]) })).toEqual([
			["CYCLIC_REFERENCE", "/roles/a/inherits"],
			["CYCLIC_REFERENCE", "/roles/undefined/inherits"],
		]);
		// Nor do its rules count in the roles that failed to name it.
		const names = Array.from({ length: 64 }, (_, index) => `z${String(index).padStart(2, "0")}`);
		expect(
			of({
				a: role([], [allow()]),
				undefined: role([], Array(256).fill(allow())),
				...Object.fromEntries(names.map((name) => [name, role([null])])),
			}),
		).toEqual(names.map((name) => ["INVALID_SHAPE", `/roles/${name}/inherits/0`]));
	});

	test("a parent that cannot be read is no type at all", () => {
		const of = (parent: unknown) =>
			findings(
				document([], {
					resources: {
						org: { actions: ["read"] },
						doc: { parent, actions: ["read"] },
						undefined: { parent: "doc", actions: ["read"] },
					},
				}),
			);
		for (const bad of [null, 12, undefined, {}])
			expect(of(bad)).toEqual(only("INVALID_SHAPE", "/resources/doc/parent"));
		expect(of("undefined")).toEqual([
			["CYCLIC_REFERENCE", "/resources/doc/parent"],
			["CYCLIC_REFERENCE", "/resources/undefined/parent"],
		]);
	});

	test("a rule for every action never reads what the schema says under `type:*`", () => {
		const of = (actions: unknown, fact: string) =>
			findings(
				document([allow({ fact }, { permission: "doc:*" })], { schema: schema({ actions }) }),
			);
		const undeclared: Finding = ["INVALID_NAME", "/roles/a/rules/0/when/fact"];
		const overlay = (added: Fields) => ({
			"doc:*": { subject: {}, context: added, resource: {} },
		});
		const wildcard: Finding = ["INVALID_NAME", "/schema/actions/doc:*"];
		for (const type of ["int", "bool"])
			expect(of(overlay({ added: field(type) }), "context.added")).toEqual([undeclared, wildcard]);
		expect(of(overlay({ added: BOOL }), "context.x")).toEqual([wildcard]);
		// Nor is a fault there a reason to stay silent. It is reported in the same stage.
		const unread: Finding = ["INVALID_SCHEMA", "/schema/actions"];
		expect(of(123, "context.added")).toEqual([undeclared, unread]);
		expect(of(123, "context.x")).toEqual([unread]);
		expect(of({ "doc:*": 1 }, "context.added")).toEqual([
			undeclared,
			["INVALID_SCHEMA", "/schema/actions/doc:*"],
			wildcard,
		]);
		// What collides under the refused key is reported as before.
		expect(of(overlay({ x: BOOL }), "context.x")).toEqual([
			wildcard,
			["INVALID_SCHEMA", "/schema/actions/doc:*/context/x"],
		]);
	});

	test("no message or pointer repeats a value of the document", () => {
		const secret = "s3cret";
		const rules = [
			allow({ fact: `context.${secret}` }),
			allow(X, { effect: secret }),
			allow(X, { permission: `doc:${secret}` }),
			allow({ op: secret, args: [] }),
			allow({ type: secret, lit: secret }),
		];
		for (const rule of rules) {
			const result = compilePolicyV2(document([rule]));
			expect(result.ok).toBe(false);
			expect(JSON.stringify(result)).not.toContain(secret);
		}
	});
});

test("the construct inventory lists what the compiler recognizes, and nothing from 1.x", () => {
	const { constructs } = handleOf(document());
	expect(constructs.version).toBe(1);
	expectDeeplyFrozen(constructs);
	const live = constructs.constructs
		.filter(({ status }) => status === "implemented")
		.map(({ kind, name }) => `${kind} ${name}`);
	expect(live).toEqual([
		"type bool",
		"type int",
		"type string",
		"type record",
		"type array",
		"expression fact",
	]);
	const names = constructs.constructs.map(({ name }) => name);
	expect(new Set(names).size).toBe(names.length);
	expect(names).not.toContain("where");
	for (const name of ["definitions", "permissionSets", "output", "date", "instant", "lit"])
		expect(names).toContain(name);
});

test("the acceptance cases of the invoice wait for the operators they need", () => {
	// A later stage runs them. Until then no case may look executed.
	expect(readdirSync(join(acceptance, "cases"))).toHaveLength(13);
	expect(compilePolicyV2(parse("invoice.json")).ok).toBe(false);
});

interface ReducedCase {
	readonly id: string;
	readonly title: string;
	readonly binding: Fields;
	readonly resource: Fields;
	readonly calls: readonly (Fields & {
		readonly operation: "check" | "explain" | "project" | "allowedScopes";
		readonly record?: unknown;
		readonly result: Fields;
	})[];
}

/** The reduced policy needs nothing beyond what is implemented. The packed consumer runs it too. */
describe("the reduced acceptance fixture", () => {
	const { policy, cases } = parse("reduced.json") as { policy: Fields; cases: ReducedCase[] };
	/** `outputs` has no prototype, which JSON cannot say. Everything else is compared as it is. */
	const comparable = (answer: Fields) =>
		answer.outputs && Object.getPrototypeOf(answer.outputs) === null
			? { ...answer, outputs: { ...answer.outputs } }
			: answer;

	test.each([
		["as written", (value: Json) => value],
		["with every key inserted in the opposite order", reverseKeys],
	])("answers every case one-shot and bound, %s", (_title, order) => {
		const handle = open(order(policy as Json));
		for (const { id, binding, resource, calls } of cases) {
			const bound = handle.bind(binding);
			for (const { operation, record, result, ...rest } of calls) {
				const point = operation === "allowedScopes" ? rest : { ...rest, resource };
				const once = operation === "project" ? handle.project : handle[operation];
				const again = operation === "project" ? bound.project : bound[operation];
				expect(comparable(once({ ...binding, ...point }, record)), id).toStrictEqual(result);
				expect(comparable(again(point, record)), id).toStrictEqual(result);
			}
		}
	});

	test("no result holds a fact value of its request", () => {
		const secrets = ["placeholder-iban", "placeholder-note", "40", "50", "yes"];
		const handle = open(policy);
		for (const { binding, resource, calls } of cases)
			for (const { operation, record, result: _result, ...rest } of calls) {
				if (operation === "allowedScopes") continue;
				const answer = JSON.stringify(handle[operation]({ ...binding, ...rest, resource }, record));
				expect(secrets.filter((secret) => answer.includes(secret))).toEqual([]);
			}
	});
});
