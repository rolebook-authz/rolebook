import { describe, expect, test } from "bun:test";
import {
	createAuthorizer,
	definePolicy,
	enforce,
	explain,
	trustedResource,
	type PolicyCondition,
} from "../src";
import {
	captureCondition,
	createConditionEvaluationCache,
	createFactReader,
} from "../src/internal/conditions";
import { type CompiledPolicy, compilePolicy } from "../src/internal/policy";
import { createCompiledAuthorizer } from "../src/internal/runtime";

const TRACE_LIMIT = 64;
const EXPLANATION_NODE_LIMIT = 256;

const subject = { type: "user", id: "alice" } as const;
const resource = (attributes: Record<string, unknown> = {}) =>
	trustedResource({ type: "document", id: "document-1" }, [], attributes);

function authorizerFor(where: PolicyCondition | undefined, effect: "allow" | "deny" = "allow") {
	return createAuthorizer(
		definePolicy({
			resources: { document: { actions: ["read", "update"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [
						{
							effect,
							permission: "document:read",
							...(where === undefined ? {} : { where }),
						},
					],
				},
			},
		}),
	).bind({
		subject,
		assignments: [
			{
				subject,
				role: "reader",
				scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
			},
		],
	});
}

function detailed(
	where: PolicyCondition | undefined,
	attributes: Record<string, unknown> = {},
	effect: "allow" | "deny" = "allow",
) {
	return authorizerFor(where, effect).explain(
		{ permission: "document:read", resource: resource(attributes) },
		{ detail: "conditions" },
	);
}

function leaf(explanation: ReturnType<typeof detailed>, index = 0) {
	const condition = explanation.trace[index]?.details?.condition;
	if (condition?.status !== "evaluated") throw new Error("expected an evaluated condition");
	const tree = condition.tree;
	if (tree?.kind !== "leaf") throw new Error("expected a leaf");
	return { condition, tree };
}

describe("condition explanations", () => {
	test("default explain adds no detail keys", () => {
		const bound = authorizerFor({ fact: "resource.flag", operator: "equals", value: true });
		const request = { permission: "document:read" as const, resource: resource({ flag: true }) };
		const plain = bound.explain(request);
		expect(Object.hasOwn(plain, "conditionTraceTruncated")).toBe(false);
		expect(plain.trace.every((entry) => !Object.hasOwn(entry, "details"))).toBe(true);
		expect(plain).toMatchObject({ allowed: true, code: "ALLOWED", traceTruncated: false });
	});

	test("every leaf operator records a satisfied result and no operand values", () => {
		const cases: Array<[PolicyCondition, Record<string, unknown>]> = [
			[{ fact: "resource.value", operator: "equals", value: "same" }, { value: "same" }],
			[{ fact: "resource.value", operator: "notEquals", value: "other" }, { value: "same" }],
			[{ fact: "resource.value", operator: "oneOf", value: ["one", "two"] }, { value: "two" }],
			[{ fact: "resource.value", operator: "noneOf", value: ["one", "two"] }, { value: "three" }],
			[{ fact: "resource.values", operator: "contains", value: "one" }, { values: ["one"] }],
			[
				{ fact: "resource.values", operator: "containsAll", value: ["one"] },
				{ values: ["one", "two"] },
			],
			[{ fact: "resource.values", operator: "sizeEquals", value: 1 }, { values: ["one"] }],
			[{ fact: "resource.value", operator: "startsWith", value: "role" }, { value: "rolebook" }],
			[{ fact: "resource.value", operator: "endsWith", value: "book" }, { value: "rolebook" }],
			[{ fact: "resource.score", operator: "lessThan", value: 2 }, { score: 1 }],
			[{ fact: "resource.score", operator: "lessThanOrEqual", value: 1 }, { score: 1 }],
			[{ fact: "resource.score", operator: "greaterThan", value: 0 }, { score: 1 }],
			[{ fact: "resource.score", operator: "greaterThanOrEqual", value: 1 }, { score: 1 }],
			[{ fact: "resource.missing", operator: "exists", value: false }, {}],
		];
		for (const [where, attributes] of cases) {
			const { tree } = leaf(detailed(where, attributes));
			expect(tree.reasonCode).toBe("SATISFIED");
			expect(tree.result).toBe(true);
			if (!("operator" in where)) throw new Error("expected a leaf");
			expect(tree.operator).toBe(where.operator);
			expect(JSON.stringify(tree)).not.toContain("rolebook");
			expect(Object.hasOwn(tree, "operandFact")).toBe(false);
		}
	});

	test("distinguishes missing facts, false results, unsupported operands, and exists", () => {
		expect(
			leaf(detailed({ fact: "resource.missing", operator: "equals", value: true })).tree,
		).toMatchObject({
			result: "unknown",
			reasonCode: "MISSING_FACT",
		});
		expect(
			leaf(detailed({ fact: "resource.flag", operator: "equals", value: false }, { flag: true }))
				.tree,
		).toMatchObject({ result: false, reasonCode: "UNSATISFIED" });
		expect(
			leaf(detailed({ fact: "resource.flag", operator: "equals", value: "1" }, { flag: 1 })).tree,
		).toMatchObject({ result: false, reasonCode: "UNSATISFIED" });
		expect(
			leaf(detailed({ fact: "resource.flag", operator: "notEquals", value: "1" }, { flag: 1 }))
				.tree,
		).toMatchObject({ result: true, reasonCode: "SATISFIED" });
		expect(
			leaf(detailed({ fact: "resource.flag", operator: "contains", value: "x" }, { flag: 1 })).tree,
		).toMatchObject({ result: "unknown", reasonCode: "UNSUPPORTED_OPERANDS" });
		const dynamic = leaf(
			detailed(
				{ fact: "resource.flag", operator: "equals", value: { fact: "subject.missing" } },
				{ flag: true },
			),
		).tree;
		expect(dynamic).toMatchObject({
			reasonCode: "MISSING_OPERAND_FACT",
			operandFact: "subject.missing",
			operandEvaluated: true,
		});
		const unread = leaf(
			detailed({
				fact: "resource.missing",
				operator: "equals",
				value: { fact: "subject.id" },
			}),
		).tree;
		expect(unread).toMatchObject({
			reasonCode: "MISSING_FACT",
			operandFact: "subject.id",
			operandEvaluated: false,
		});
	});

	test("a missing left fact does not read its dynamic operand", () => {
		const input = { subject, assignments: [], context: {} };
		const facts = createFactReader(input, resource({}));
		const reads: string[] = [];
		const counting: typeof facts = (fact) => {
			reads.push(fact.fact);
			return facts(fact);
		};
		const captured = captureCondition(
			{ fact: "resource.missing", operator: "equals", value: { fact: "subject.id" } },
			counting,
			createConditionEvaluationCache(),
			{ remaining: 8 },
		);
		expect(reads).toEqual(["resource.missing"]);
		expect(captured.node).toMatchObject({ operandEvaluated: false, reasonCode: "MISSING_FACT" });
	});

	test("a spent node budget keeps the decision and omits the unretained condition", () => {
		const yes: PolicyCondition = { fact: "resource.flag", operator: "equals", value: true };
		const no: PolicyCondition = { fact: "resource.flag", operator: "equals", value: false };
		const spent: PolicyCondition = {
			all: [...Array.from({ length: EXPLANATION_NODE_LIMIT - 2 }, () => yes), no],
		};
		const explanation = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: {
						scope: "document",
						rules: [
							{ effect: "deny", permission: "document:read", where: spent },
							{ effect: "deny", permission: "document:read", where: { all: [no] } },
							{ effect: "allow", permission: "document:read" },
						],
					},
				},
			}),
		)
			.bind({
				subject,
				assignments: [
					{
						subject,
						role: "reader",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			})
			.explain(
				{ permission: "document:read", resource: resource({ flag: true }) },
				{ detail: "conditions" },
			);
		const first = explanation.trace[0]?.details?.condition;
		const second = explanation.trace[1]?.details?.condition;
		expect(explanation.allowed).toBe(true);
		expect(explanation.conditionTraceTruncated).toBe(true);
		expect(first).toMatchObject({ status: "evaluated", result: false, truncated: false });
		expect(second).toMatchObject({ status: "evaluated", result: false, truncated: true });
		expect(second?.status === "evaluated" ? second.tree : undefined).toBeUndefined();
	});

	test("logical operators keep evaluation order, short-circuit skips, and unknown", () => {
		const yes: PolicyCondition = { fact: "resource.flag", operator: "equals", value: true };
		const no: PolicyCondition = { fact: "resource.flag", operator: "equals", value: false };
		const missing: PolicyCondition = { fact: "resource.missing", operator: "equals", value: true };
		const attributes = { flag: true };
		const allShort = detailed({ all: [yes, no, yes] }, attributes);
		const allTree = allShort.trace[0]?.details?.condition;
		expect(allTree).toMatchObject({
			status: "evaluated",
			result: false,
			truncated: false,
			tree: { operator: "all", skippedChildren: 1, childrenTruncated: false },
		});
		if (allTree?.status === "evaluated" && allTree.tree?.kind === "logical")
			expect(allTree.tree.children).toHaveLength(2);
		expect(detailed({ any: [no, yes, no] }, attributes).trace[0]?.details?.condition).toMatchObject(
			{
				result: true,
				tree: { operator: "any", skippedChildren: 1 },
			},
		);
		expect(detailed({ none: [no] }, { flag: true }).trace[0]?.details?.condition).toMatchObject({
			result: true,
			tree: { operator: "none", skippedChildren: 0 },
		});
		expect(detailed({ not: yes }, attributes).trace[0]?.details?.condition).toMatchObject({
			result: false,
			tree: { operator: "not", skippedChildren: 0 },
		});
		expect(
			detailed({ all: [yes, missing] }, attributes).trace[0]?.details?.condition,
		).toMatchObject({
			result: "unknown",
		});
		expect(detailed({ any: [missing, no] }, attributes).trace[0]?.details?.condition).toMatchObject(
			{
				result: "unknown",
			},
		);
		expect(detailed({ not: missing }, attributes).trace[0]?.details?.condition).toMatchObject({
			result: "unknown",
		});
	});

	test("unknown denies match and unknown allows do not", () => {
		const where: PolicyCondition = { fact: "resource.missing", operator: "equals", value: true };
		expect(detailed(where, {}, "deny")).toMatchObject({
			allowed: false,
			code: "EXPLICIT_DENY",
			trace: [
				{
					outcome: "matched",
					details: { reasonCode: "CONDITION_UNKNOWN_DENY" },
				},
			],
		});
		expect(detailed(where)).toMatchObject({
			allowed: false,
			code: "NOT_GRANTED",
			trace: [
				{
					outcome: "not_matched",
					details: { reasonCode: "CONDITION_UNKNOWN_ALLOW" },
				},
			],
		});
		expect(
			detailed({ fact: "resource.flag", operator: "equals", value: true }, { flag: false }, "deny"),
		).toMatchObject({
			allowed: false,
			code: "NOT_GRANTED",
			trace: [{ outcome: "not_matched", details: { reasonCode: "CONDITION_FALSE" } }],
		});
	});

	test("permission and field mismatches do not evaluate the condition", () => {
		const where: PolicyCondition = { fact: "resource.missing", operator: "equals", value: true };
		const bound = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read", "update"] } },
				roles: {
					reader: {
						scope: "document",
						rules: [
							{ effect: "deny", permission: "document:update", where },
							{ effect: "deny", permission: "document:read", where, fields: ["title"] },
						],
					},
				},
			}),
		).bind({
			subject,
			assignments: [
				{
					subject,
					role: "reader",
					scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
				},
			],
		});
		const explanation = bound.explain(
			{ permission: "document:read", resource: resource(), field: "body" },
			{ detail: "conditions" },
		);
		expect(explanation).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
		expect(explanation.trace.map((entry) => entry.details)).toEqual([
			{
				ruleId: "reader:0",
				reasonCode: "PERMISSION_MISMATCH",
				condition: { status: "not_evaluated", reasonCode: "PERMISSION_MISMATCH" },
			},
			{
				ruleId: "reader:1",
				reasonCode: "FIELD_MISMATCH",
				condition: { status: "not_evaluated", reasonCode: "FIELD_MISMATCH" },
			},
		]);
	});

	test("names the defining role for an inherited rule and prefers the subject over a group", () => {
		const where: PolicyCondition = { fact: "resource.flag", operator: "equals", value: true };
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				base: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read", where }],
				},
				child: { scope: "document", inherits: ["base"], rules: [] },
			},
		});
		const document = resource({ flag: true });
		const inherited = createAuthorizer(policy)
			.bind({
				subject,
				assignments: [
					{
						subject,
						role: "child",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			})
			.explain({ permission: "document:read", resource: document }, { detail: "conditions" });
		expect(inherited.trace).toEqual([
			expect.objectContaining({
				role: "base",
				details: expect.objectContaining({ ruleId: "base:0" }),
			}),
		]);
		const both = createAuthorizer(policy)
			.bind({
				subject,
				principals: [{ type: "team", id: "design" }],
				assignments: [
					{
						subject: { type: "team", id: "design" },
						role: "base",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
					{
						subject,
						role: "child",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			})
			.explain({ permission: "document:read", resource: document }, { detail: "conditions" });
		expect(both.trace).toHaveLength(1);
		expect(both.trace[0]).not.toHaveProperty("via");
		const group = createAuthorizer(policy)
			.bind({
				subject,
				principals: [{ type: "team", id: "design" }],
				assignments: [
					{
						subject: { type: "team", id: "design" },
						role: "base",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			})
			.explain({ permission: "document:read", resource: document }, { detail: "conditions" });
		expect(group.trace[0]?.via).toEqual({ type: "team", id: "design" });
	});

	test("freezes the trace and omits runtime values", () => {
		const explanation = detailed(
			{ fact: "resource.token", operator: "equals", value: "super-secret-value" },
			{ token: "super-secret-value" },
		);
		expect(Object.isFrozen(explanation)).toBe(true);
		expect(Object.isFrozen(explanation.trace)).toBe(true);
		expect(Object.isFrozen(explanation.trace[0])).toBe(true);
		expect(Object.isFrozen(explanation.trace[0]?.details)).toBe(true);
		expect(JSON.stringify(explanation)).not.toContain("super-secret-value");
	});

	test("keeps decision fields aligned across check, explain, detailed explain, and enforce", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: { fact: "resource.flag", operator: "equals", value: true },
						},
					],
				},
			},
		});
		const request = {
			subject,
			assignments: [
				{
					subject,
					role: "reader" as const,
					scope: {
						resource: { type: "document" as const, id: "document-1" },
						appliesTo: "self" as const,
					},
				},
			],
			permission: "document:read" as const,
			resource: resource({ flag: true }),
		};
		const checked = explain(policy, request);
		const detailedDecision = explain(policy, request, { detail: "conditions" });
		const enforced = enforce(policy, request);
		const decisionOf = (value: {
			readonly allowed: boolean;
			readonly code: string;
			readonly reason: string;
			readonly permission: string;
			readonly matched?: unknown;
		}) => ({
			allowed: value.allowed,
			code: value.code,
			reason: value.reason,
			permission: value.permission,
			matched: value.matched,
		});
		expect(decisionOf(detailedDecision)).toEqual(decisionOf(checked));
		expect(decisionOf(enforced)).toEqual(decisionOf(checked));
		expect(decisionOf(createAuthorizer(policy).check(request))).toEqual(decisionOf(checked));
		expect(checked.traceTruncated).toBe(false);
		expect(detailedDecision.conditionTraceTruncated).toBe(false);
	});

	test("records the worked mixed omission and the exact-fit sibling", () => {
		const no: PolicyCondition = { fact: "resource.flag", operator: "equals", value: "no" };
		const yes: PolicyCondition = { fact: "resource.flag", operator: "equals", value: "yes" };
		const filler = (count: number): PolicyCondition => ({
			any: Array.from({ length: count }, () => no),
		});
		const observe = (fillerLeaves: number) => {
			const policy = definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: {
						scope: "document",
						rules: [
							{ effect: "deny", permission: "document:read", where: filler(fillerLeaves) },
							{
								effect: "allow",
								permission: "document:read",
								where: { all: [yes, no, yes] },
							},
						],
					},
				},
			});
			return createAuthorizer(policy)
				.bind({
					subject,
					assignments: [
						{
							subject,
							role: "reader",
							scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
						},
					],
				})
				.explain(
					{ permission: "document:read", resource: resource({ flag: "yes" }) },
					{ detail: "conditions" },
				);
		};
		const mixed = observe(253);
		const mixedCondition = mixed.trace[1]?.details?.condition;
		expect(mixed.conditionTraceTruncated).toBe(true);
		expect(mixedCondition).toMatchObject({
			status: "evaluated",
			result: false,
			truncated: true,
			tree: {
				operator: "all",
				result: false,
				skippedChildren: 1,
				childrenTruncated: true,
			},
		});
		if (mixedCondition?.status === "evaluated" && mixedCondition.tree?.kind === "logical")
			expect(mixedCondition.tree.children).toHaveLength(1);
		const exact = observe(252);
		expect(exact.conditionTraceTruncated).toBe(false);
		expect(exact.trace[1]?.details?.condition).toMatchObject({
			truncated: false,
			tree: { skippedChildren: 1, childrenTruncated: false },
		});
	});

	test("stops collecting conditions after the rule cap without changing the decision", () => {
		const where: PolicyCondition = {
			any: [
				{ fact: "resource.flag", operator: "equals", value: "no" },
				{ fact: "resource.flag", operator: "equals", value: "no" },
				{ fact: "resource.flag", operator: "equals", value: "no" },
			],
		};
		const rules = [
			...Array.from({ length: TRACE_LIMIT }, () => ({
				effect: "deny" as const,
				permission: "document:read" as const,
				where,
			})),
			{
				effect: "allow" as const,
				permission: "document:read" as const,
				where: {
					fact: "resource.flag",
					operator: "equals",
					value: "yes",
				} satisfies PolicyCondition,
			},
		];
		const bound = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: { reader: { scope: "document", rules } },
			}),
		).bind({
			subject,
			assignments: [
				{
					subject,
					role: "reader",
					scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
				},
			],
		});
		const request = { permission: "document:read" as const, resource: resource({ flag: "yes" }) };
		const explanation = bound.explain(request, { detail: "conditions" });
		expect(explanation).toMatchObject({
			allowed: true,
			code: "ALLOWED",
			traceTruncated: true,
			conditionTraceTruncated: false,
		});
		expect(explanation.trace).toHaveLength(TRACE_LIMIT);
		expect(explanation.trace.every((entry) => entry.effect === "deny")).toBe(true);
		expect(bound.check(request)).toMatchObject({ allowed: true, code: "ALLOWED" });
	});

	test("a pre-rule denial and an evaluator fault keep an empty detailed trace", () => {
		const malformed = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
				},
			}),
		).explain(
			{
				subject,
				assignments: [
					{
						subject,
						role: "missing" as "reader",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
				permission: "document:read",
				resource: resource(),
			},
			{ detail: "conditions" },
		);
		expect(malformed).toMatchObject({
			allowed: false,
			code: "UNKNOWN_ROLE",
			trace: [],
			traceTruncated: false,
			conditionTraceTruncated: false,
		});
		const fault = new Error("evaluator fault");
		const compiled = compilePolicy(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
				},
			}),
		);
		const reported: unknown[] = [];
		const authorizer = createCompiledAuthorizer(
			{
				policy: compiled.policy,
				roles: {
					has: () => true,
					get: () => [
						{
							id: "reader:0",
							effect: "allow",
							permission: "document:read",
							resourceType: "document",
							action: "read",
							role: "reader",
							get where(): never {
								throw fault;
							},
						},
					],
				},
			} as unknown as CompiledPolicy,
			(error) => {
				reported.push(error);
			},
		);
		const explained = authorizer
			.bind({
				subject,
				assignments: [
					{
						subject,
						role: "reader",
						scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
					},
				],
			})
			.explain({ permission: "document:read", resource: resource() }, { detail: "conditions" });
		expect(explained).toMatchObject({
			allowed: false,
			code: "INVALID_REQUEST",
			trace: [],
			traceTruncated: false,
			conditionTraceTruncated: false,
		});
		expect(reported).toEqual([fault]);
	});

	test("malformed options fall back without a fault, and a hostile proxy cannot change the snapshot", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				reader: {
					scope: "document",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: { fact: "resource.flag", operator: "equals", value: true },
						},
					],
				},
			},
		});
		const reported: unknown[] = [];
		const authorizer = createAuthorizer(policy, {
			onInternalError: (error) => {
				reported.push(error);
			},
		});
		const request = {
			subject,
			assignments: [
				{
					subject,
					role: "reader" as const,
					scope: {
						resource: { type: "document" as const, id: "document-1" },
						appliesTo: "self" as const,
					},
				},
			],
			permission: "document:read" as const,
			resource: resource({ flag: true }),
		};
		const fallbacks: unknown[] = [
			null,
			1,
			"conditions",
			[],
			{},
			{ detail: undefined },
			{ detail: "rules" },
			{ detail: "conditions", extra: true },
			Object.create({ detail: "conditions" }),
		];
		for (const options of fallbacks) {
			const explanation = authorizer.explain(request, options as never);
			expect(Object.hasOwn(explanation, "conditionTraceTruncated")).toBe(false);
			expect(explanation.allowed).toBe(true);
		}
		const hidden = {};
		Object.defineProperty(hidden, "detail", { value: "conditions", enumerable: false });
		expect(
			Object.hasOwn(authorizer.explain(request, hidden as never), "conditionTraceTruncated"),
		).toBe(false);
		let invoked = false;
		const accessor = {};
		Object.defineProperty(accessor, "detail", {
			enumerable: true,
			get() {
				invoked = true;
				return "conditions";
			},
		});
		expect(
			Object.hasOwn(authorizer.explain(request, accessor as never), "conditionTraceTruncated"),
		).toBe(false);
		expect(invoked).toBe(false);
		const frozen = Object.freeze({ detail: "conditions" as const });
		expect(authorizer.explain(request, frozen).conditionTraceTruncated).toBe(false);
		const throwing = new Proxy(
			{ detail: "conditions" },
			{
				ownKeys() {
					throw new Error("options inspection");
				},
			},
		);
		expect(
			Object.hasOwn(authorizer.explain(request, throwing as never), "conditionTraceTruncated"),
		).toBe(false);
		const attributes = { flag: true };
		const mutable = {
			...request,
			resource: {
				ref: { type: "document", id: "document-1" },
				ancestors: [],
				attributes,
			},
		};
		const hostile = new Proxy(
			{ detail: "conditions" as const },
			{
				ownKeys(target) {
					attributes.flag = false;
					return Reflect.ownKeys(target);
				},
			},
		);
		expect(authorizer.explain(mutable, hostile as never)).toMatchObject({
			allowed: true,
			conditionTraceTruncated: false,
		});
		expect(reported).toEqual([]);
	});

	test("a maximum valid explanation stays under one mebibyte", () => {
		const segment = `a${"b".repeat(127)}`;
		const fact = `resource.${segment}` as const;
		expect(fact.length).toBeLessThanOrEqual(512);
		const leafCondition: PolicyCondition = { fact, operator: "equals", value: "no" };
		const where: PolicyCondition = { any: Array.from({ length: 255 }, () => leafCondition) };
		const explanation = detailed(where, { [segment]: "yes" }, "deny");
		const bytes = Buffer.byteLength(JSON.stringify(explanation));
		const maxFact = 512;
		const maxPath = 256;
		const maxName = 128;
		// Rules that do not decide share EXPLANATION_NODE_LIMIT nodes; the deciding rule's whole
		// condition, at most the same number of nodes, is retained beside them.
		const bound =
			TRACE_LIMIT * (maxName * 4 + maxFact) +
			2 * EXPLANATION_NODE_LIMIT * (maxFact * 2 + maxPath + 128);
		expect(bound).toBeLessThan(1024 * 1024);
		expect(bytes).toBeLessThan(1024 * 1024);
		expect(explanation.trace[0]?.details?.condition).toMatchObject({ truncated: false });
	});
});
