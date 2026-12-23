import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
	createAuthorizer,
	type DecisionExplanation,
	type DecisionTraceDetails,
	type DecisionTraceEntry,
	type PolicyRule,
	type RoleAssignment,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	type CoverageCase,
	type CoverageEvaluator,
	CoverageFailure,
	coverCases,
	createTally,
	HarnessError,
	noteExplanation,
	summarize,
} from "./coverage-report.js";

const doc = { type: "doc", id: "d" };
const user = { type: "user", id: "u" };
const permission = "doc:read";

const assign = (role: string): RoleAssignment => ({
	subject: user,
	role,
	scope: { resource: doc, appliesTo: "self" },
});
const whenStatus = (value: string) =>
	({ fact: "resource.status", operator: "equals", value }) as const;
const readerPolicy = (rules: readonly PolicyRule[], actions = ["read"]): RolebookPolicy => ({
	resources: { doc: { actions } },
	roles: { reader: { scope: "doc", rules } },
});
const makeCase = (
	policyLocator: string,
	policy: RolebookPolicy,
	overrides: Partial<CoverageCase> = {},
): CoverageCase => ({
	locator: `${policyLocator}-case`,
	policyLocator,
	policy,
	permission,
	subject: user,
	assignments: [assign("reader")],
	resource: doc,
	ancestors: [],
	attributes: {},
	...overrides,
});

/** Run the suite on the real authorizer, keeping the explanations the report leaves out. */
function run(cases: readonly CoverageCase[]) {
	const explanations: DecisionExplanation[] = [];
	const report = coverCases(cases, (policy) => {
		const real = createAuthorizer(policy);
		return {
			check: (request) => real.check(request),
			explain: (request, options) => {
				const explanation = real.explain(request, options);
				explanations.push(explanation);
				return explanation;
			},
		};
	});
	return { report, explanations, codes: explanations.map(({ code }) => code) };
}

function thrown(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		return error;
	}
	throw new Error("expected a throw");
}

const zero = {
	notEvaluated: 0,
	evaluatedNotMatched: 0,
	conditionsEvaluated: 0,
	trueResults: 0,
	falseResults: 0,
	unknownResults: 0,
	truncatedCases: 0,
	conditionTruncatedCases: 0,
};

const gapPolicy = readerPolicy(
	["alpha", "beta", "gamma", "delta"].map((value) => ({
		effect: "allow",
		permission,
		where: whenStatus(value),
	})),
);
const twoAllows = readerPolicy([
	{ effect: "allow", permission },
	{ effect: "allow", permission },
]);

describe("G0 precedence", () => {
	type Fixture = {
		policy: RolebookPolicy;
		cases: {
			name: string;
			attributes: Record<string, unknown>;
			field?: string;
			decision: string;
			trace: string[];
		}[];
	};
	const fixture = JSON.parse(
		readFileSync(
			new URL("../../../tests/rolebook-baseline/precedence.json", import.meta.url),
			"utf8",
		),
	) as Fixture;

	test("reads the ten cases in both assignment orders", () => {
		const person = { type: "person", id: "s" };
		const group = { type: "team", id: "g" };
		const space = { type: "space", id: "w" };
		const grant: RoleAssignment = { ...assign("reader"), subject: person };
		const restriction: RoleAssignment = {
			subject: group,
			role: "guard",
			scope: { resource: space, appliesTo: "descendants" },
		};
		const orders = [
			[grant, restriction],
			[restriction, grant],
		];
		const { report, explanations, codes } = run(
			orders.flatMap((assignments, order) =>
				fixture.cases.map((item, index) =>
					makeCase("precedence", fixture.policy, {
						locator: `g0-${order}-${index}`,
						subject: person,
						principals: [group],
						assignments,
						ancestors: [space],
						attributes: item.attributes,
						...(item.field === undefined ? {} : { field: item.field }),
					}),
				),
			),
		);
		const twice = [...fixture.cases, ...fixture.cases];
		expect(fixture.cases).toHaveLength(10);
		expect(codes as string[]).toEqual(twice.map((item) => item.decision));
		expect(
			explanations.map(({ trace }) =>
				trace.map((entry) => `${entry.role}:${entry.details?.reasonCode}`),
			),
		).toEqual(twice.map((item) => item.trace));
		expect(report).toEqual({
			policies: [
				{
					...zero,
					locator: "precedence",
					declaring: 2,
					observed: 2,
					matched: 2,
					noObservedMatch: [],
					notEvaluated: 4,
					evaluatedNotMatched: 6,
					conditionsEvaluated: 16,
					trueResults: 8,
					falseResults: 6,
					unknownResults: 2,
					incomplete: [],
				},
			],
		});
		expect(JSON.stringify(report)).not.toMatch(/restricted-marker|open-marker/);
	});
});

describe("synthetic outcomes", () => {
	const gapCases = ["alpha", "beta", "gamma"].map((status) =>
		makeCase("gap", gapPolicy, { locator: `gap-${status}`, attributes: { status } }),
	);

	test("gap names the one rule no request reached", () => {
		const { report } = run(gapCases);
		expect(report.policies).toEqual([
			{
				...zero,
				locator: "gap",
				declaring: 4,
				observed: 3,
				matched: 3,
				noObservedMatch: ["rule/reader:3"],
				evaluatedNotMatched: 3,
				conditionsEvaluated: 6,
				trueResults: 3,
				falseResults: 3,
				incomplete: [],
			},
		]);
	});

	test("the report is deeply frozen", () => {
		const { report } = run(gapCases);
		expect(Object.isFrozen(report)).toBe(true);
		expect(Object.isFrozen(report.policies)).toBe(true);
		for (const policy of report.policies) {
			expect(Object.isFrozen(policy)).toBe(true);
			expect(Object.isFrozen(policy.noObservedMatch)).toBe(true);
			expect(Object.isFrozen(policy.incomplete)).toBe(true);
		}
	});

	test("inherit counts an inherited origin once, under the role that declares it", () => {
		const policy: RolebookPolicy = {
			resources: { doc: { actions: ["read"] } },
			roles: {
				editor: {
					scope: "doc",
					rules: [{ effect: "allow", permission, where: whenStatus("editor") }],
				},
				chief: {
					scope: "doc",
					inherits: ["editor"],
					rules: [{ effect: "allow", permission, where: whenStatus("chief") }],
				},
			},
		};
		const chief = makeCase("inherit", policy, {
			locator: "inherit-chief",
			assignments: [assign("chief")],
			attributes: { status: "chief" },
		});
		const both = makeCase("inherit", policy, {
			locator: "inherit-both",
			assignments: [assign("editor"), assign("chief")],
			attributes: { status: "editor" },
		});

		const first = run([chief]);
		expect(
			first.explanations[0]?.trace.map(({ details }) => [details?.ruleId, details?.reasonCode]),
		).toEqual([
			["editor:0", "CONDITION_FALSE"],
			["chief:0", "MATCHED"],
		]);
		expect(first.report.policies[0]).toMatchObject({
			declaring: 2,
			observed: 2,
			matched: 1,
			noObservedMatch: ["rule/editor:0"],
			trueResults: 1,
			falseResults: 1,
		});

		const { report, explanations } = run([chief, both]);
		expect(explanations[1]?.trace.map(({ details }) => details?.ruleId)).toEqual(["editor:0"]);
		expect(report.policies[0]).toMatchObject({
			declaring: 2,
			observed: 2,
			matched: 2,
			noObservedMatch: [],
			incomplete: [],
		});
	});

	test("never merges the same policy under two locators", () => {
		const { report } = run([
			makeCase("first", gapPolicy, { attributes: { status: "alpha" } }),
			makeCase("second", gapPolicy, { attributes: { status: "delta" } }),
		]);
		expect(report.policies.map(({ locator, matched }) => [locator, matched])).toEqual([
			["first", 1],
			["second", 1],
		]);
		expect(report.policies[0]?.noObservedMatch).toContain("rule/reader:3");
		expect(report.policies[1]?.noObservedMatch).not.toContain("rule/reader:3");
	});

	test("an unknown deny decides and counts as matched", () => {
		const { report, codes } = run([
			makeCase(
				"unknown-deny",
				readerPolicy([{ effect: "deny", permission, where: whenStatus("blocked") }]),
			),
		]);
		expect(codes).toEqual(["EXPLICIT_DENY"]);
		expect(report.policies[0]).toMatchObject({
			...zero,
			matched: 1,
			conditionsEvaluated: 1,
			unknownResults: 1,
			incomplete: [],
		});
	});

	test("a field mismatch is not evaluated", () => {
		const { report, codes } = run([
			makeCase("field", readerPolicy([{ effect: "deny", permission, fields: ["secret"] }]), {
				field: "title",
			}),
		]);
		expect(codes).toEqual(["NOT_GRANTED"]);
		expect(report.policies[0]).toMatchObject({
			...zero,
			observed: 1,
			matched: 0,
			notEvaluated: 1,
			noObservedMatch: ["rule/reader:0"],
			incomplete: [],
		});
	});

	test("a permission mismatch is not evaluated, even with a condition", () => {
		const { report, codes } = run([
			makeCase(
				"permission",
				readerPolicy(
					[
						{ effect: "deny", permission: "doc:edit", where: whenStatus("blocked") },
						{ effect: "allow", permission },
					],
					["edit", "read"],
				),
			),
		]);
		expect(codes).toEqual(["ALLOWED"]);
		expect(report.policies[0]).toMatchObject({
			...zero,
			matched: 1,
			notEvaluated: 1,
			incomplete: [],
		});
	});

	test("two identical allows credit only the rule id the trace names", () => {
		const { report } = run([makeCase("twins", twoAllows)]);
		expect(report.policies[0]).toMatchObject({
			...zero,
			observed: 1,
			matched: 1,
			noObservedMatch: ["rule/reader:1"],
			incomplete: [],
		});
	});

	test("the trace cap leaves the deciding rule uncredited", () => {
		const capped = {
			allowOrigin: "reader:64",
			policy: readerPolicy([
				...Array.from({ length: 64 }, (_, index) => ({
					effect: "deny" as const,
					permission,
					where: whenStatus(`blocked${index}`),
				})),
				{ effect: "allow", permission },
			]),
		};
		const { report, explanations, codes } = run([
			makeCase("trace-cap", capped.policy, { attributes: { status: "active" } }),
		]);
		expect(codes).toEqual(["ALLOWED"]);
		expect(explanations[0]?.trace).toHaveLength(64);
		expect(explanations[0]?.traceTruncated).toBe(true);
		expect(explanations[0]?.trace.every(({ effect }) => effect === "deny")).toBe(true);
		const [policy] = report.policies;
		expect(policy).toMatchObject({
			...zero,
			declaring: 65,
			observed: 64,
			matched: 0,
			evaluatedNotMatched: 64,
			conditionsEvaluated: 64,
			falseResults: 64,
			truncatedCases: 1,
			// 65 origins have no observed match, one past the bound on names.
			incomplete: ["bounded", "truncated"],
		});
		expect(policy?.noObservedMatch).toHaveLength(64);
		expect(policy?.noObservedMatch).toContain(`rule/${capped.allowOrigin}`);
	});
});

describe("harness failures", () => {
	const allow = readerPolicy([{ effect: "allow", permission }]);
	const wrap =
		(change: (real: CoverageEvaluator) => Partial<CoverageEvaluator>) =>
		(policy: RolebookPolicy): CoverageEvaluator => {
			const real = createAuthorizer(policy);
			return {
				check: (request) => real.check(request),
				explain: (request, options) => real.explain(request, options),
				...change(real),
			};
		};

	test("a disagreement throws the case locator and no report", () => {
		const error = thrown(() =>
			coverCases(
				[makeCase("disagree", allow, { attributes: { status: "private-value" } })],
				wrap(() => ({
					check: (request) => ({
						allowed: false,
						code: "NOT_GRANTED",
						reason: "No allow rule matched.",
						permission: request.permission,
					}),
				})),
			),
		);
		expect(error).toBeInstanceOf(CoverageFailure);
		expect(error).toMatchObject({ code: "DECISION_DISAGREEMENT", locator: "disagree-case" });
		expect((error as Error).message).toBe("DECISION_DISAGREEMENT disagree-case");
	});

	test.each([
		["reason", { reason: "Other." }],
		["policyVersion", { policyVersion: "2" }],
		["permission", { permission: "doc:edit" }],
		["matched role", { matched: { effect: "allow", role: "other", permission } }],
		["matched via", { matched: { effect: "allow", role: "reader", permission, via: user } }],
	] as const)("a different %s is a disagreement", (_name, change) => {
		const error = thrown(() =>
			coverCases(
				[makeCase("differ", allow)],
				wrap((real) => ({ check: (request) => ({ ...real.check(request), ...change }) })),
			),
		);
		expect(error).toBeInstanceOf(CoverageFailure);
	});

	test("the live calls leave frozen attributes unchanged", () => {
		const attributes = Object.freeze({ status: "alpha", tags: Object.freeze(["one"]) });
		const seen: boolean[] = [];
		coverCases(
			[makeCase("frozen", gapPolicy, { attributes })],
			wrap((real) => ({
				check: (request) => {
					seen.push(
						Object.isFrozen(request),
						Object.isFrozen(request.assignments),
						Object.isFrozen(request.resource.attributes),
						Object.isFrozen(request.resource.attributes.tags),
					);
					return real.check(request);
				},
			})),
		);
		expect(seen).toEqual([true, true, true, true]);
		expect(attributes).toEqual({ status: "alpha", tags: ["one"] });
	});

	test("changing the caller's attributes throws INPUT_MUTATED", () => {
		const attributes = { status: "alpha" };
		const error = thrown(() =>
			coverCases(
				[makeCase("mutated", gapPolicy, { attributes })],
				wrap((real) => ({
					explain: (request, options) => {
						attributes.status = "beta";
						return real.explain(request, options);
					},
				})),
			),
		);
		expect(error).toBeInstanceOf(HarnessError);
		expect(error).toMatchObject({ code: "INPUT_MUTATED", message: "INPUT_MUTATED" });
	});

	test("mutating the caller's attributes to a non-JSON value throws INPUT_MUTATED", () => {
		const attributes: Record<string, unknown> = { status: "alpha" };
		const error = thrown(() =>
			coverCases(
				[makeCase("non-json", gapPolicy, { attributes })],
				wrap((real) => ({
					check: (request) => {
						attributes.status = undefined;
						return real.check(request);
					},
				})),
			),
		);
		expect(error).toBeInstanceOf(HarnessError);
		expect(error).toMatchObject({ code: "INPUT_MUTATED", message: "INPUT_MUTATED" });
	});

	test("writing, defining, deleting, or re-prototyping the frozen request throws INPUT_MUTATED", () => {
		for (const mutate of [
			(request: Parameters<CoverageEvaluator["check"]>[0]) => {
				(request.resource.attributes as Record<string, unknown>).status = "beta";
			},
			(request: Parameters<CoverageEvaluator["check"]>[0]) => {
				Object.defineProperty(request.resource.attributes, "extra", { value: 1 });
			},
			(request: Parameters<CoverageEvaluator["check"]>[0]) => {
				delete (request.resource.attributes as Record<string, unknown>).status;
			},
			(request: Parameters<CoverageEvaluator["check"]>[0]) => {
				Object.setPrototypeOf(request.resource.attributes, null);
			},
		]) {
			const error = thrown(() =>
				coverCases(
					[makeCase("write", gapPolicy, { attributes: { status: "alpha" } })],
					wrap((real) => ({
						check: (request) => {
							mutate(request);
							return real.check(request);
						},
					})),
				),
			);
			expect(error).toBeInstanceOf(HarnessError);
			expect(error).toMatchObject({ code: "INPUT_MUTATED" });
		}
	});

	test("any other wrapper error, including TypeError, passes through unchanged", () => {
		for (const failure of [new RangeError("wrapper"), new TypeError("wrapper bug")]) {
			const error = thrown(() =>
				coverCases(
					[makeCase("throws", allow)],
					wrap(() => ({
						check: () => {
							throw failure;
						},
					})),
				),
			);
			expect(error).toBe(failure);
		}
	});

	test("a reused mutable decision object cannot hide disagreement", () => {
		const error = thrown(() =>
			coverCases(
				[makeCase("reused", allow)],
				wrap((real) => {
					const shared: Record<string, unknown> = {};
					return {
						check: (request) => {
							const result = real.check(request);
							Object.assign(shared, result, { allowed: false, code: "NOT_GRANTED" });
							return shared as unknown as ReturnType<CoverageEvaluator["check"]>;
						},
						explain: (request, options) => {
							const result = real.explain(request, options);
							Object.assign(shared, result);
							return shared as unknown as ReturnType<CoverageEvaluator["explain"]>;
						},
					};
				}),
			),
		);
		expect(error).toBeInstanceOf(CoverageFailure);
		expect(error).toMatchObject({
			code: "DECISION_DISAGREEMENT",
			message: "DECISION_DISAGREEMENT reused-case",
		});
	});

	test("null vs undefined policyVersion, matched, or via shape is a disagreement", () => {
		const notGranted = readerPolicy([]);
		for (const [policy, change] of [
			[allow, { policyVersion: null }],
			[notGranted, { matched: null }],
			[
				allow,
				{
					matched: {
						effect: "allow",
						role: "reader",
						permission,
						via: null,
					},
				},
			],
			[
				allow,
				{
					matched: {
						effect: "allow",
						role: "reader",
						permission,
						via: { type: undefined, id: undefined },
					},
				},
			],
		] as const) {
			const error = thrown(() =>
				coverCases(
					[makeCase("strict-eq", policy)],
					wrap((real) => ({
						check: (request) => {
							const result = real.check(request);
							if (policy === notGranted) expect(result.matched).toBeUndefined();
							return {
								...result,
								...change,
							} as unknown as ReturnType<CoverageEvaluator["check"]>;
						},
					})),
				),
			);
			expect(error).toBeInstanceOf(CoverageFailure);
			expect(error).toMatchObject({ code: "DECISION_DISAGREEMENT" });
		}
	});

	test("policy mutation in the evaluator factory throws INPUT_MUTATED", () => {
		const receivedError = thrown(() =>
			coverCases([makeCase("factory-mut", allow)], (policy) => {
				const real = createAuthorizer(policy);
				const reader = policy.roles.reader;
				if (!reader) throw new Error("expected reader role");
				(reader.rules as PolicyRule[]).push({ effect: "allow", permission });
				return {
					check: (request) => real.check(request),
					explain: (request, options) => real.explain(request, options),
				};
			}),
		);
		expect(receivedError).toBeInstanceOf(HarnessError);
		expect(receivedError).toMatchObject({ code: "INPUT_MUTATED" });

		const sourcePolicy = readerPolicy([{ effect: "allow", permission }]);
		const sourceError = thrown(() =>
			coverCases([makeCase("source-mut", sourcePolicy)], (policy) => {
				const real = createAuthorizer(policy);
				const reader = sourcePolicy.roles.reader;
				if (!reader) throw new Error("expected reader role");
				(reader.rules as PolicyRule[]).push({ effect: "allow", permission });
				return {
					check: (request) => real.check(request),
					explain: (request, options) => real.explain(request, options),
				};
			}),
		);
		expect(sourceError).toBeInstanceOf(HarnessError);
		expect(sourceError).toMatchObject({ code: "INPUT_MUTATED" });

		const secondPolicy = readerPolicy([{ effect: "allow", permission }]);
		let calls = 0;
		const crossCaseError = thrown(() =>
			coverCases([makeCase("first", allow), makeCase("second", secondPolicy)], (policy) => {
				calls++;
				const real = createAuthorizer(policy);
				if (calls === 1) {
					const reader = secondPolicy.roles.reader;
					if (!reader) throw new Error("expected reader role");
					(reader.rules as PolicyRule[]).push({ effect: "allow", permission });
				}
				return {
					check: (request) => real.check(request),
					explain: (request, options) => real.explain(request, options),
				};
			}),
		);
		expect(crossCaseError).toBeInstanceOf(HarnessError);
		expect(crossCaseError).toMatchObject({ code: "INPUT_MUTATED" });
	});

	test("accepts a dense rules array with a null prototype", () => {
		const rules = Object.setPrototypeOf([{ effect: "allow" as const, permission }], null);
		const nullProtoPolicy: RolebookPolicy = {
			resources: { doc: { actions: ["read"] } },
			roles: { reader: { scope: "doc", rules } },
		};
		expect(createTally("null-proto", nullProtoPolicy).origins.size).toBe(1);
		expect(coverCases([makeCase("null-proto", nullProtoPolicy)]).policies[0]).toMatchObject({
			...zero,
			declaring: 1,
			observed: 1,
			matched: 1,
			incomplete: [],
		});
	});

	test("bounds cases and locators before any check", () => {
		let checks = 0;
		const counting = wrap((real) => ({
			check: (request) => {
				checks++;
				return real.check(request);
			},
		}));
		const sameLocator = (length: number) =>
			Array.from({ length }, (_, index) => makeCase("many", allow, { locator: `case-${index}` }));
		const locators = (length: number) =>
			Array.from({ length }, (_, index) => makeCase(`policy-${index}`, allow));

		for (const cases of [sameLocator(257), locators(33)])
			expect(thrown(() => coverCases(cases, counting))).toMatchObject({
				name: "HarnessError",
				code: "BOUNDED",
			});
		expect(checks).toBe(0);

		expect(coverCases(sameLocator(256), counting).policies).toHaveLength(1);
		expect(coverCases(locators(32), counting).policies).toHaveLength(32);
		expect(checks).toBe(288);
	});

	test("rejects a locator outside the synthetic grammar or non-string without repeating it", () => {
		for (const change of [
			{ locator: "Private Name" },
			{ policyLocator: "9policy" },
			{ locator: "a".repeat(33) },
			{ locator: null as unknown as string },
			{ policyLocator: undefined as unknown as string },
			{ locator: true as unknown as string },
			{ policyLocator: ["policy"] as unknown as string },
		])
			expect(thrown(() => coverCases([makeCase("locator", allow, change)]))).toMatchObject({
				code: "INVALID_LOCATOR",
				message: "INVALID_LOCATOR",
			});
	});

	test("rejects malformed cases and invalid-input decisions", () => {
		const missingAncestors = makeCase("missing-ancestors", allow) as Record<string, unknown>;
		delete missingAncestors.ancestors;
		const missingAttributes = makeCase("missing-attributes", allow) as Record<string, unknown>;
		delete missingAttributes.attributes;
		const extraKey = { ...makeCase("extra-key", allow), unexpected: true };
		const emptySubject = makeCase("empty-subject", allow, { subject: { type: "user", id: "" } });
		const symbolProp = makeCase("sym", allow);
		Object.defineProperty(symbolProp, Symbol("hidden"), { value: 1 });
		const nonEnumAttr = makeCase("non-enum-attr", allow, { attributes: {} });
		Object.defineProperty(nonEnumAttr.attributes, "hidden", { value: "x", enumerable: false });
		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		const cyclicAttr = makeCase("cyclic", allow, { attributes: cycle });
		const extraArrayProp: unknown[] = [];
		Object.defineProperty(extraArrayProp, "extra", { value: 1, enumerable: true });
		const badAncestors = makeCase("bad-ancestors", allow, {
			ancestors: extraArrayProp as unknown as CoverageCase["ancestors"],
		});
		const symArray: unknown[] = [];
		Object.defineProperty(symArray, Symbol("s"), { value: 1 });
		const symAncestors = makeCase("sym-ancestors", allow, {
			ancestors: symArray as unknown as CoverageCase["ancestors"],
		});
		const nonEnumArray: unknown[] = [1];
		Object.defineProperty(nonEnumArray, "0", { value: 1, enumerable: false });
		const nonEnumAncestors = makeCase("non-enum-ancestors", allow, {
			ancestors: nonEnumArray as unknown as CoverageCase["ancestors"],
		});
		const nonPlainAttr = makeCase("non-plain", allow, {
			attributes: new Date(0) as unknown as Record<string, unknown>,
		});
		const protoNullContext = makeCase("proto-ctx-null", allow, {
			context: JSON.parse('{"__proto__":null}') as Record<string, unknown>,
		});
		const protoStrContext = makeCase("proto-ctx-str", allow, {
			context: JSON.parse('{"__proto__":"evil"}') as Record<string, unknown>,
		});
		const protoSubject = makeCase("proto-subject", allow, {
			subject: JSON.parse('{"type":"user","id":"u","__proto__":null}') as CoverageCase["subject"],
		});
		const protoAssignment = makeCase("proto-assignment", allow, {
			assignments: [
				JSON.parse(
					'{"subject":{"type":"user","id":"u"},"role":"reader","scope":{"resource":{"type":"doc","id":"d"},"appliesTo":"self"},"__proto__":null}',
				) as RoleAssignment,
			],
		});
		const protoAttr = makeCase("proto-attr", allow, {
			attributes: JSON.parse('{"__proto__":null}') as Record<string, unknown>,
		});
		const emptyResource = makeCase("empty-resource", allow, {
			resource: { type: "doc", id: "" },
		});
		const sparseAncestors: unknown[] = [];
		sparseAncestors.length = 1;
		const sparseCase = makeCase("sparse-ancestors", allow, {
			ancestors: sparseAncestors as CoverageCase["ancestors"],
		});
		const undefinedAttr = makeCase("undefined-attr", allow, {
			attributes: { status: undefined },
		});

		for (const bad of [
			null,
			missingAncestors,
			missingAttributes,
			extraKey,
			emptySubject,
			symbolProp,
			nonEnumAttr,
			cyclicAttr,
			badAncestors,
			symAncestors,
			nonEnumAncestors,
			nonPlainAttr,
			protoNullContext,
			protoStrContext,
			protoSubject,
			protoAssignment,
			protoAttr,
			emptyResource,
			sparseCase,
			undefinedAttr,
		])
			expect(thrown(() => coverCases([bad as CoverageCase]))).toMatchObject({
				code: "MALFORMED_CASE",
				message: "MALFORMED_CASE",
			});
	});

	test("rejects malformed policies before canonicalization strips own-key faults", () => {
		const nonEnumVersion = { ...allow };
		Object.defineProperty(nonEnumVersion, "version", { value: "1", enumerable: false });
		expect(thrown(() => coverCases([makeCase("bad-version", nonEnumVersion)]))).toMatchObject({
			code: "MALFORMED_POLICY",
		});

		const rulesWithExtra = [{ effect: "allow" as const, permission }];
		Object.defineProperty(rulesWithExtra, "extra", { value: true, enumerable: true });
		const badRulesPolicy: RolebookPolicy = {
			resources: { doc: { actions: ["read"] } },
			roles: { reader: { scope: "doc", rules: rulesWithExtra } },
		};
		expect(thrown(() => coverCases([makeCase("bad-rules", badRulesPolicy)]))).toMatchObject({
			code: "MALFORMED_POLICY",
		});

		const dupNonEnumVersion = { ...allow };
		Object.defineProperty(dupNonEnumVersion, "version", { value: "2", enumerable: false });
		expect(
			thrown(() => coverCases([makeCase("dup", allow), makeCase("dup", dupNonEnumVersion)])),
		).toMatchObject({ code: "MALFORMED_POLICY" });

		const dupUndefinedVersion = { ...allow, version: undefined } as unknown as RolebookPolicy;
		expect(
			thrown(() => coverCases([makeCase("dup", allow), makeCase("dup", dupUndefinedVersion)])),
		).toMatchObject({ code: "MALFORMED_POLICY" });

		const sparseRules: PolicyRule[] = [];
		sparseRules.length = 1;
		const dupSparseRules: RolebookPolicy = {
			resources: { doc: { actions: ["read"] } },
			roles: { reader: { scope: "doc", rules: sparseRules } },
		};
		expect(
			thrown(() => coverCases([makeCase("dup", allow), makeCase("dup", dupSparseRules)])),
		).toMatchObject({ code: "MALFORMED_POLICY" });
	});

	test("published query-testkit entry point never exposes coverage-report helpers", async () => {
		const indexSource = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
		expect(indexSource).not.toMatch(/\b(?:noteExplanation|coverCases)\b/);
		const built = (await import("../src/index.js")) as Record<string, unknown>;
		expect(Object.keys(built)).not.toContain("noteExplanation");
		expect(Object.keys(built)).not.toContain("coverCases");
	});

	test("one policy locator holds one policy, whatever its key order", () => {
		const reordered: RolebookPolicy = {
			roles: { reader: { rules: [{ permission, effect: "allow" }], scope: "doc" } },
			resources: { doc: { actions: ["read"] } },
		};
		expect(
			coverCases([makeCase("same", allow), makeCase("same", reordered)]).policies,
		).toHaveLength(1);
		for (const other of [twoAllows, { ...allow, version: "2" }])
			expect(
				thrown(() => coverCases([makeCase("same", allow), makeCase("same", other)])),
			).toMatchObject({ code: "POLICY_MISMATCH" });
	});
});

describe("noteExplanation", () => {
	const conditional = readerPolicy([{ effect: "allow", permission, where: whenStatus("alpha") }]);
	const denied = readerPolicy([{ effect: "deny", permission }]);
	const matchedAllow = { effect: "allow", role: "reader", permission } as const;
	const absentMatch: DecisionTraceDetails = {
		ruleId: "reader:0",
		reasonCode: "MATCHED",
		condition: { status: "absent" },
	};
	const entry = (details?: DecisionTraceDetails, outcome: "matched" | "not_matched" = "matched") =>
		({
			...matchedAllow,
			outcome,
			reason: "synthetic",
			...(details ? { details } : {}),
		}) satisfies DecisionTraceEntry;
	const allowed = (
		trace: readonly DecisionTraceEntry[],
		overrides: Partial<DecisionExplanation> = {},
	): DecisionExplanation => ({
		allowed: true,
		code: "ALLOWED",
		reason: "An allow rule matched.",
		permission,
		matched: matchedAllow,
		trace,
		traceTruncated: false,
		conditionTraceTruncated: false,
		...overrides,
	});
	const note = (policy: RolebookPolicy, explanation: DecisionExplanation) => {
		const tally = createTally("pure", policy);
		noteExplanation(tally, explanation);
		return summarize(tally);
	};
	const nothing = { ...zero, observed: 0, matched: 0 };

	test("identical origins without details are ambiguous and credit neither", () => {
		expect(note(twoAllows, allowed([entry()]))).toMatchObject({
			...nothing,
			noObservedMatch: ["rule/reader:0", "rule/reader:1"],
			incomplete: ["ambiguous", "missing_evidence"],
		});
	});

	test("a unique origin without details is still not credited", () => {
		expect(note(conditional, allowed([entry()]))).toMatchObject({
			...nothing,
			incomplete: ["missing_evidence"],
		});
	});

	test("optionsRejected skips the trace", () => {
		expect(
			note(conditional, allowed([entry(absentMatch)], { optionsRejected: true })),
		).toMatchObject({ ...nothing, incomplete: ["rejected_detail"] });
	});

	test("a real explanation with rejected options is recorded the same way", () => {
		const rejected = createAuthorizer(conditional).explain(
			{
				subject: user,
				assignments: [assign("reader")],
				permission,
				resource: { ref: doc, ancestors: [], attributes: { status: "alpha" } },
			},
			{ detail: "rules" } as never,
		);
		expect(rejected.optionsRejected).toBe(true);
		expect(note(conditional, rejected)).toMatchObject({
			...nothing,
			incomplete: ["rejected_detail"],
		});
	});

	test("condition truncation still counts a retained rule id", () => {
		const details: DecisionTraceDetails = {
			ruleId: "reader:0",
			reasonCode: "MATCHED",
			condition: { status: "evaluated", result: true, truncated: true },
		};
		expect(
			note(conditional, allowed([entry(details)], { conditionTraceTruncated: true })),
		).toMatchObject({
			...zero,
			observed: 1,
			matched: 1,
			conditionsEvaluated: 1,
			trueResults: 1,
			conditionTruncatedCases: 1,
			noObservedMatch: [],
			incomplete: ["condition_truncated"],
		});
	});

	test("a dense trace array with a null prototype is tallied normally", () => {
		const trace = Object.setPrototypeOf(
			[entry(absentMatch)],
			null,
		) as unknown as DecisionTraceEntry[];
		expect(note(conditional, allowed(trace))).toMatchObject({
			...zero,
			observed: 1,
			matched: 1,
			noObservedMatch: [],
			incomplete: [],
		});
	});

	test("trace truncation does not backfill the deciding rule", () => {
		expect(note(conditional, allowed([], { traceTruncated: true }))).toMatchObject({
			...nothing,
			truncatedCases: 1,
			incomplete: ["truncated"],
		});
	});

	test("an unknown allow is evaluated and not matched", () => {
		const { matched: _matched, ...undecided } = allowed([
			entry(
				{
					ruleId: "reader:0",
					reasonCode: "CONDITION_UNKNOWN_ALLOW",
					condition: { status: "evaluated", result: "unknown", truncated: false },
				},
				"not_matched",
			),
		]);
		expect(
			note(conditional, {
				...undecided,
				allowed: false,
				code: "NOT_GRANTED",
				reason: "No allow rule matched.",
			}),
		).toMatchObject({
			...zero,
			observed: 1,
			matched: 0,
			evaluatedNotMatched: 1,
			conditionsEvaluated: 1,
			unknownResults: 1,
			noObservedMatch: ["rule/reader:0"],
			incomplete: [],
		});
	});

	const evaluated = (result: true | false | "unknown") =>
		({ status: "evaluated", result, truncated: false }) as const;
	test.each<[string, RolebookPolicy, DecisionExplanation]>([
		["an unknown rule id", conditional, allowed([entry({ ...absentMatch, ruleId: "reader:1" })])],
		["a rule id of another rule", denied, allowed([entry(absentMatch)])],
		[
			"a result that contradicts its reason",
			conditional,
			allowed([entry({ ...absentMatch, condition: evaluated(false) })]),
		],
		[
			"an evaluated mismatch",
			conditional,
			allowed([
				entry(absentMatch),
				entry(
					{
						ruleId: "reader:0",
						reasonCode: "FIELD_MISMATCH",
						condition: evaluated(true),
					},
					"not_matched",
				),
			]),
		],
		[
			"an unknown deny reason on an allow",
			conditional,
			allowed([
				entry({
					ruleId: "reader:0",
					reasonCode: "CONDITION_UNKNOWN_DENY",
					condition: evaluated("unknown"),
				}),
			]),
		],
		[
			"an outcome that contradicts its reason",
			conditional,
			allowed([entry(absentMatch, "not_matched")]),
		],
		[
			"a match the decision does not confirm",
			conditional,
			allowed([entry(absentMatch)], { matched: { ...matchedAllow, via: user } }),
		],
		["a decision with no deciding entry", conditional, allowed([])],
		[
			"two MATCHED entries for duplicate allows",
			twoAllows,
			allowed([entry(absentMatch), entry({ ...absentMatch, ruleId: "reader:1" })]),
		],
		[
			"a mismatched not_evaluated reasonCode",
			conditional,
			allowed([
				entry(absentMatch),
				entry(
					{
						ruleId: "reader:0",
						reasonCode: "FIELD_MISMATCH",
						condition: { status: "not_evaluated", reasonCode: "PERMISSION_MISMATCH" },
					},
					"not_matched",
				),
			]),
		],
		[
			"a string result on an evaluated condition",
			conditional,
			allowed([
				entry({
					...absentMatch,
					condition: { status: "evaluated", result: "true" as unknown as true, truncated: false },
				}),
			]),
		],
		[
			"an unknown condition status",
			conditional,
			allowed([
				entry({
					...absentMatch,
					condition: { status: "other" } as unknown as DecisionTraceDetails["condition"],
				}),
			]),
		],
		[
			"an omitted condition",
			conditional,
			allowed([
				entry({
					ruleId: "reader:0",
					reasonCode: "MATCHED",
				} as unknown as DecisionTraceDetails),
			]),
		],
		[
			"a null condition",
			conditional,
			allowed([
				entry({
					ruleId: "reader:0",
					reasonCode: "MATCHED",
					condition: null as unknown as DecisionTraceDetails["condition"],
				}),
			]),
		],
		[
			"an unrecognized outcome",
			conditional,
			allowed([
				{
					...entry({
						ruleId: "reader:0",
						reasonCode: "PERMISSION_MISMATCH",
						condition: { status: "absent" },
					}),
					outcome: "unexpected",
				} as unknown as DecisionTraceEntry,
			]),
		],
		[
			"a null via on matched and trace entry",
			conditional,
			allowed(
				[
					{
						...entry(absentMatch),
						via: null,
					} as unknown as DecisionTraceEntry,
				],
				{
					matched: { ...matchedAllow, via: null } as unknown as NonNullable<
						DecisionExplanation["matched"]
					>,
				},
			),
		],
		[
			"an empty via object on matched and trace entry",
			conditional,
			allowed(
				[
					{
						...entry(absentMatch),
						via: {},
					} as unknown as DecisionTraceEntry,
				],
				{
					matched: { ...matchedAllow, via: {} } as unknown as NonNullable<
						DecisionExplanation["matched"]
					>,
				},
			),
		],
		[
			"empty string via fields on matched and trace entry",
			conditional,
			allowed(
				[
					{
						...entry(absentMatch),
						via: { type: "", id: "" },
					} as unknown as DecisionTraceEntry,
				],
				{
					matched: { ...matchedAllow, via: { type: "", id: "" } } as unknown as NonNullable<
						DecisionExplanation["matched"]
					>,
				},
			),
		],
		[
			"a sparse trace array",
			conditional,
			allowed(
				(() => {
					const sparse: DecisionTraceEntry[] = [entry(absentMatch)];
					sparse.length = 2;
					return sparse;
				})(),
			),
		],
	])("%s is missing evidence", (name, policy, explanation) => {
		const summary = note(policy, explanation);
		expect(summary.incomplete).toEqual(["missing_evidence"]);
		expect(summary).toMatchObject(zero);
		const expected =
			name === "an evaluated mismatch" || name === "a mismatched not_evaluated reasonCode" ? 1 : 0;
		expect({ observed: summary.observed, matched: summary.matched }).toEqual({
			observed: expected,
			matched: expected,
		});
	});
});
