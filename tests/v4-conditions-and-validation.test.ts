import { describe, expect, test } from "bun:test";
import {
	type BindInput,
	createAuthorizer,
	definePolicy,
	type PolicyCondition,
	type RoleDefinition,
	trustedResource,
	type TrustedResource,
} from "../src";
import {
	type ConditionEvaluationCache,
	createConditionEvaluationCache,
	createFactReader,
	evaluateCondition as evaluateWithReader,
	splitFact,
} from "../src/internal/conditions.js";

const subject = { type: "user", id: "user-1" } as const;
const document = (attributes: Record<string, unknown> = {}) => ({
	ref: { type: "document", id: "document-1" },
	ancestors: [],
	attributes,
});
const assignment = {
	subject,
	role: "member" as const,
	scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
};

const policyFor = (where: PolicyCondition) =>
	definePolicy({
		resources: { document: { actions: ["read"] } },
		roles: {
			member: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read", where }],
			},
		},
	});

/** Evaluate one condition directly, with its own fact reader, as a single rule would be. */
const evaluateCondition = (
	condition: PolicyCondition,
	input: BindInput,
	resource: TrustedResource,
	cache?: ConditionEvaluationCache,
) => evaluateWithReader(condition, createFactReader(input, resource), cache);

const allowed = (where: PolicyCondition, attributes: Record<string, unknown>) =>
	createAuthorizer(policyFor(where))
		.bind({ subject, assignments: [assignment] })
		.check({ permission: "document:read", resource: document(attributes) }).allowed;

describe("v4 policy conditions", () => {
	test("containsAll scales linearly with bounded collection operands", () => {
		// Count element reads instead of timing, so the check is deterministic on shared runners.
		// Indexed membership reads each operand element a constant number of times; the former
		// pairwise implementation read the actual collection once per expected item, which grows
		// with the square of the collection size.
		const elementReads = (size: number) => {
			let reads = 0;
			const counted = (values: readonly string[]) =>
				new Proxy([...values], {
					get(target, key, receiver) {
						if (typeof key === "string" && /^\d+$/.test(key)) reads++;
						return Reflect.get(target, key, receiver);
					},
				});
			const values = Array.from({ length: size }, (_, index) => `value-${index}`);
			const condition: PolicyCondition = {
				fact: "resource.values",
				operator: "containsAll",
				// Put the miss last so every expected item must be checked.
				value: counted([...values.slice(0, -1), "missing"]) as never,
			};
			const result = evaluateCondition(
				condition,
				{ subject, assignments: [] },
				document({ values: counted(values) }),
			);
			expect(result).toBe(false);
			return reads;
		};
		for (const size of [16, 128]) expect(elementReads(size)).toBeLessThanOrEqual(2 * size);
		// The same bound as the former timing ratio: 8x the input must stay far below 64x the work.
		expect(elementReads(128) / elementReads(16)).toBeLessThan(32);
	});

	test("containsAll preserves structural equality for nested collection values", () => {
		expect(
			allowed(
				{
					fact: "resource.values",
					operator: "containsAll",
					value: [
						{
							label: "rolebook",
							metadata: { alpha: 1, beta: [true, "two"] },
						},
					],
				},
				{
					values: [
						{
							metadata: { beta: [true, "two"], alpha: 1 },
							label: "rolebook",
						},
					],
				},
			),
		).toBe(true);
	});

	test("direct containsAll evaluation falls back safely for unsupported and cyclic values", () => {
		const condition: PolicyCondition = {
			fact: "context.actual",
			operator: "containsAll",
			value: { fact: "context.expected" },
		};
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);

		expect(
			evaluateCondition(
				condition,
				{ subject, assignments: [], context: { actual: [cyclic], expected: [cyclic] } },
				document(),
			),
		).toBe(true);
		const unsupported = new Date();
		expect(
			evaluateCondition(
				condition,
				{ subject, assignments: [], context: { actual: [unsupported], expected: [unsupported] } },
				document(),
			),
		).toBe(true);
		expect(
			evaluateCondition(
				condition,
				{ subject, assignments: [], context: { actual: ["one"], expected: [undefined] } },
				document(),
			),
		).toBe(false);
		const descriptorFailure = new Proxy(Object.freeze(["one"]), {
			ownKeys: () => {
				throw new Error("descriptor inspection failed");
			},
		});
		expect(
			evaluateCondition(
				condition,
				{
					subject,
					assignments: [],
					context: { actual: descriptorFailure, expected: Object.freeze(["one"]) },
				},
				document(),
				createConditionEvaluationCache(),
			),
		).toBe(true);
		expect(
			evaluateCondition(
				{ fact: "context.actual", operator: "equals", value: { fact: "context.expected" } },
				{ subject, assignments: [], context: { actual: ["one"], expected: ["one"] } },
				document(),
			),
		).toBe(true);
		expect(
			evaluateCondition(
				{ fact: "context.actual", operator: "equals", value: { fact: "context.expected" } },
				{
					subject,
					assignments: [],
					context: { actual: { value: "one" }, expected: { value: "one" } },
				},
				document(),
			),
		).toBe(true);
		const sharedLeft = { nested: "same" };
		const sharedRight = { nested: "same" };
		expect(
			evaluateCondition(
				{ fact: "context.actual", operator: "equals", value: { fact: "context.expected" } },
				{
					subject,
					assignments: [],
					context: {
						actual: [sharedLeft, sharedLeft],
						expected: [sharedRight, sharedRight],
					},
				},
				document(),
			),
		).toBe(true);
	});

	test("structural equality stops on cycles and still compares shared values in full", () => {
		const equals = (actual: unknown, expected: unknown) =>
			evaluateCondition(
				{ fact: "context.actual", operator: "equals", value: { fact: "context.expected" } },
				{ subject, assignments: [], context: { actual, expected } },
				document(),
			);
		const cyclicArray = () => {
			const value: unknown[] = [];
			value.push(value);
			return value;
		};
		const cyclicObject = () => {
			const value: Record<string, unknown> = { name: "same" };
			value.self = value;
			return value;
		};
		const mutual = () => {
			const left: Record<string, unknown> = {};
			left.items = [{ parent: left }];
			return left;
		};
		// A cycle is equal only to itself: two separate ones stop at the first repeated pair.
		for (const cyclic of [cyclicArray, cyclicObject, mutual]) {
			const value = cyclic();
			expect(equals(value, value)).toBe(true);
			expect(equals(value, cyclic())).toBe(false);
			expect(equals([1, value], [1, cyclic()])).toBe(false);
		}

		// A pair is tracked only while it is open, so repeating it beside itself is not a cycle.
		const left = { nested: ["same"] };
		const right = { nested: ["same"] };
		expect(equals([left, left], [right, right])).toBe(true);
		expect(equals({ a: left, b: left }, { b: right, a: right })).toBe(true);
		expect(equals([left, left], [right, { nested: ["other"] }])).toBe(false);

		// 17 nested arrays are compared, and an 18th is past the depth limit.
		const nested = (levels: number) => {
			let value: unknown = "leaf";
			for (let level = 0; level < levels; level++) value = [value];
			return value;
		};
		expect(equals(nested(17), nested(17))).toBe(true);
		expect(equals(nested(18), nested(18))).toBe(false);
	});

	test("scalar comparisons keep strict equality and allocate no cycle tracking", () => {
		const candidates = Array.from({ length: 128 }, (_, index) => `value-${index}`);
		const evaluate = (
			operator: "equals" | "notEquals" | "oneOf" | "noneOf" | "contains",
			actual: unknown,
			expected: unknown,
		) =>
			evaluateCondition(
				{ fact: "context.actual", operator, value: { fact: "context.expected" } },
				{ subject, assignments: [], context: { actual, expected } },
				document(),
			);
		const NativeMap = globalThis.Map;
		let maps = 0;
		globalThis.Map = class<K, V> extends NativeMap<K, V> {
			constructor(entries?: Iterable<readonly [K, V]> | null) {
				super(entries);
				maps++;
			}
		} as MapConstructor;
		const results: unknown[] = [];
		let structural: unknown;
		let scalarMaps: number;
		try {
			results.push(
				evaluate("oneOf", "missing", candidates),
				evaluate("oneOf", "value-127", candidates),
				evaluate("noneOf", "missing", candidates),
				evaluate("noneOf", "value-0", candidates),
				evaluate("contains", candidates, "missing"),
				evaluate("equals", "value-1", "value-1"),
				evaluate("notEquals", "value-1", "value-2"),
			);
			scalarMaps = maps;
			structural = evaluate("oneOf", ["a"], [["b"], ["a"]]);
		} finally {
			globalThis.Map = NativeMap;
		}
		expect(results).toEqual([false, true, true, false, false, true, true]);
		expect(scalarMaps).toBe(0);
		// The counter does see structural comparisons.
		expect(structural).toBe(true);
		expect(maps).toBe(2);

		const mixed = [1, "1", true, null, 0, "", [], {}];
		for (const [index, actual] of mixed.entries())
			for (const [other, expected] of mixed.entries()) {
				expect(evaluate("equals", actual, expected)).toBe(index === other);
				expect(evaluate("oneOf", actual, [expected])).toBe(index === other);
				expect(evaluate("noneOf", actual, [expected])).toBe(index !== other);
			}
	});

	test("direct containsAll evaluation does not retain mutable operand results", () => {
		const condition: PolicyCondition = {
			fact: "context.actual",
			operator: "containsAll",
			value: { fact: "context.expected" },
		};
		const input = {
			subject,
			assignments: [],
			context: { actual: ["one"], expected: ["one"] },
		};
		const cache = createConditionEvaluationCache();

		expect(evaluateCondition(condition, input, document(), cache)).toBe(true);
		input.context.expected[0] = "two";
		expect(evaluateCondition(condition, input, document(), cache)).toBe(false);
		input.context.actual[0] = "two";
		expect(evaluateCondition(condition, input, document(), cache)).toBe(true);

		// The arrays are frozen, the entries inside them are not - that is the point of the probe.
		const frozenActualEntry = { value: "one" };
		const frozenExpectedEntry = { value: "one" };
		const shallowFrozenInput = {
			subject,
			assignments: [],
			context: {
				actual: Object.freeze([frozenActualEntry]),
				expected: Object.freeze([frozenExpectedEntry]),
			},
		};
		const shallowFrozenCache = createConditionEvaluationCache();
		expect(evaluateCondition(condition, shallowFrozenInput, document(), shallowFrozenCache)).toBe(
			true,
		);
		frozenExpectedEntry.value = "two";
		expect(evaluateCondition(condition, shallowFrozenInput, document(), shallowFrozenCache)).toBe(
			false,
		);
		frozenActualEntry.value = "two";
		expect(evaluateCondition(condition, shallowFrozenInput, document(), shallowFrozenCache)).toBe(
			true,
		);
	});

	test("a fact reader builds each root once and keeps lookup semantics unchanged", () => {
		let subjectSpreads = 0;
		let resourceSpreads = 0;
		const counted = (attributes: Record<string, unknown>, onSpread: () => void) =>
			new Proxy(attributes, {
				ownKeys: (target) => {
					onSpread();
					return Reflect.ownKeys(target);
				},
			});
		const subjectAttributes: Record<string, unknown> = {
			id: "owner",
			type: "admin",
			team: "red",
			profile: { level: 3 },
		};
		const input = {
			subject: {
				...subject,
				attributes: counted(subjectAttributes, () => subjectSpreads++),
			},
			assignments: [],
			context: { region: "eu" },
		};
		const resource = {
			...document(),
			attributes: counted({ id: "shadow-id", team: "red", flags: ["a"] }, () => resourceSpreads++),
		};
		const reader = createFactReader(input, resource);
		const facts = (fact: string) => reader(splitFact(fact));

		expect(facts("subject.id")).toEqual({ exists: true, value: "user-1" });
		expect(facts("subject.type")).toEqual({ exists: true, value: "user" });
		expect(facts("subject.team")).toEqual({ exists: true, value: "red" });
		expect(facts("subject.profile.level")).toEqual({ exists: true, value: 3 });
		expect(facts("subject.missing")).toEqual({ exists: false, value: undefined });
		// Own properties only: inherited members of the root are absent, not readable.
		expect(facts("subject.toString")).toEqual({ exists: false, value: undefined });
		expect(facts("subject.id.length")).toEqual({ exists: false, value: undefined });
		expect(facts("resource.id")).toEqual({ exists: true, value: "document-1" });
		expect(facts("resource.type")).toEqual({ exists: true, value: "document" });
		expect(facts("resource.flags")).toEqual({ exists: true, value: ["a"] });
		expect(facts("resource.hasOwnProperty")).toEqual({ exists: false, value: undefined });
		expect(facts("context.region")).toEqual({ exists: true, value: "eu" });
		expect(subjectSpreads).toBe(1);
		expect(resourceSpreads).toBe(1);

		// A shared reader serves every node of every condition evaluated with it.
		const compound: PolicyCondition = {
			all: [
				{ fact: "subject.team", operator: "equals", value: { fact: "resource.team" } },
				{ not: { fact: "subject.id", operator: "equals", value: "owner" } },
				{ any: [{ fact: "resource.type", operator: "equals", value: "document" }] },
				{ none: [{ fact: "resource.id", operator: "equals", value: "shadow-id" }] },
			],
		};
		expect(evaluateWithReader(compound, reader)).toBe(true);
		expect(
			evaluateWithReader({ fact: "subject.missing", operator: "equals", value: "x" }, reader),
		).toBe("unknown");
		expect(
			evaluateWithReader({ fact: "subject.team", operator: "equals", value: "blue" }, reader),
		).toBe(false);
		expect(
			evaluateWithReader({ fact: "subject.missing", operator: "exists", value: false }, reader),
		).toBe(true);
		expect(subjectSpreads).toBe(1);
		expect(resourceSpreads).toBe(1);

		// A new reader builds its own roots, so a caller's later change is observed.
		expect(evaluateCondition(compound, input, resource)).toBe(true);
		expect(subjectSpreads).toBe(2);
		expect(resourceSpreads).toBe(2);
		subjectAttributes.team = "blue";
		expect(evaluateCondition(compound, input, resource)).toBe(false);
		expect(subjectSpreads).toBe(3);
	});

	test("large valid deny sets with repeated containsAll operands allow only after every deny misses", () => {
		const values = Array.from({ length: 128 }, (_, index) => `value-${index}`);
		const where: PolicyCondition = {
			fact: "context.values",
			operator: "containsAll",
			value: { fact: "context.expected" },
		};
		const roles: Record<
			string,
			RoleDefinition<string, "document:read", "document">
		> = Object.fromEntries(
			Array.from({ length: 8 }, (_, roleIndex) => [
				`deny-${roleIndex}`,
				{
					scope: "document" as const,
					rules: Array.from({ length: 256 }, () => ({
						effect: "deny" as const,
						permission: "document:read" as const,
						where,
					})),
				},
			]),
		);
		roles.member = {
			scope: "document",
			inherits: Array.from({ length: 8 }, (_, roleIndex) => `deny-${roleIndex}`),
			rules: [{ effect: "allow", permission: "document:read" }],
		};
		const authorization = createAuthorizer(
			definePolicy({ resources: { document: { actions: ["read"] } }, roles }),
		).bind({
			subject,
			assignments: [{ ...assignment, role: "member" }],
			context: { values, expected: [...values.slice(0, -1), "missing"] },
		});

		const result = authorization.check({ permission: "document:read", resource: document() });
		expect(result).toMatchObject({ allowed: true, code: "ALLOWED" });
	});

	test("every leaf operator can grant when its typed operands match", () => {
		const cases: Array<[PolicyCondition, Record<string, unknown>]> = [
			[{ fact: "resource.value", operator: "equals", value: "same" }, { value: "same" }],
			[{ fact: "resource.value", operator: "notEquals", value: "other" }, { value: "same" }],
			[{ fact: "resource.value", operator: "oneOf", value: ["one", "two"] }, { value: "two" }],
			[{ fact: "resource.value", operator: "noneOf", value: ["one", "two"] }, { value: "three" }],
			[{ fact: "resource.values", operator: "contains", value: "one" }, { values: ["one", "two"] }],
			[
				{ fact: "resource.values", operator: "containsAll", value: ["one", "two"] },
				{ values: ["one", "two", "three"] },
			],
			[{ fact: "resource.values", operator: "sizeEquals", value: 2 }, { values: ["one", "two"] }],
			[{ fact: "resource.value", operator: "startsWith", value: "role" }, { value: "rolebook" }],
			[{ fact: "resource.value", operator: "endsWith", value: "book" }, { value: "rolebook" }],
			[{ fact: "resource.score", operator: "lessThan", value: 2 }, { score: 1 }],
			[{ fact: "resource.score", operator: "lessThanOrEqual", value: 1 }, { score: 1 }],
			[{ fact: "resource.score", operator: "greaterThan", value: 0 }, { score: 1 }],
			[{ fact: "resource.score", operator: "greaterThanOrEqual", value: 1 }, { score: 1 }],
		];

		for (const [where, attributes] of cases) expect(allowed(where, attributes)).toBe(true);
	});

	test("missing facts are three-valued and never turn logical negation into a grant", () => {
		const missing: PolicyCondition = { fact: "resource.missing", operator: "equals", value: true };
		const trueLeaf: PolicyCondition = { fact: "resource.flag", operator: "equals", value: true };
		const falseLeaf: PolicyCondition = { fact: "resource.flag", operator: "equals", value: false };

		for (const where of [
			missing,
			{ all: [missing, trueLeaf] },
			{ all: [missing, falseLeaf] },
			{ any: [missing, falseLeaf] },
			{ none: [missing, falseLeaf] },
			{ none: [missing, trueLeaf] },
			{ not: missing },
		] satisfies PolicyCondition[]) {
			expect(allowed(where, { flag: true })).toBe(false);
		}
		expect(allowed({ any: [missing, trueLeaf] }, { flag: true })).toBe(true);
		expect(allowed({ fact: "resource.missing", operator: "exists", value: false }, {})).toBe(true);
		expect(allowed({ fact: "resource.missing", operator: "exists" }, {})).toBe(false);
		expect(
			allowed(
				{ not: { fact: "resource.tags", operator: "contains", value: "blocked" } },
				{ tags: 42 },
			),
		).toBe(false);
	});

	test("dynamic collection operands must resolve to non-empty arrays", () => {
		const cases: readonly [PolicyCondition, Record<string, unknown>][] = [
			[
				{ fact: "resource.value", operator: "oneOf", value: { fact: "context.values" } },
				{ value: "one" },
			],
			[
				{ fact: "resource.value", operator: "noneOf", value: { fact: "context.values" } },
				{ value: "one" },
			],
			[
				{ fact: "resource.values", operator: "containsAll", value: { fact: "context.values" } },
				{ values: ["one"] },
			],
		];
		for (const [where, attributes] of cases) {
			const authorization = createAuthorizer(policyFor(where)).bind({
				subject,
				assignments: [assignment],
				context: { values: [] },
			});
			expect(
				authorization.check({ permission: "document:read", resource: document(attributes) }),
			).toMatchObject({ allowed: false, code: "NOT_GRANTED" });
			const denyAuthorization = createAuthorizer(
				definePolicy({
					resources: { document: { actions: ["read"] } },
					roles: {
						member: {
							scope: "document",
							rules: [
								{ effect: "allow", permission: "document:read" },
								{ effect: "deny", permission: "document:read", where },
							],
						},
					},
				}),
			).bind({ subject, assignments: [assignment], context: { values: [] } });
			expect(
				denyAuthorization.check({ permission: "document:read", resource: document(attributes) }),
			).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
		}
	});

	test("empty string needles fail closed for strings while array membership remains useful", () => {
		for (const operator of ["startsWith", "endsWith"] as const) {
			expect(() => policyFor({ fact: "resource.value", operator, value: "" })).toThrow();
		}

		for (const operator of ["contains", "startsWith", "endsWith"] as const) {
			const where: PolicyCondition = {
				fact: "resource.value",
				operator,
				value: { fact: "context.needle" },
			};
			const authorization = createAuthorizer(policyFor(where)).bind({
				subject,
				assignments: [assignment],
				context: { needle: "" },
			});
			expect(
				authorization.check({
					permission: "document:read",
					resource: document({ value: "rolebook" }),
				}).allowed,
			).toBe(false);

			const denyAuthorization = createAuthorizer(
				definePolicy({
					resources: { document: { actions: ["read"] } },
					roles: {
						member: {
							scope: "document",
							rules: [
								{ effect: "allow", permission: "document:read" },
								{ effect: "deny", permission: "document:read", where },
							],
						},
					},
				}),
			).bind({ subject, assignments: [assignment], context: { needle: "" } });
			expect(
				denyAuthorization.check({
					permission: "document:read",
					resource: document({ value: "rolebook" }),
				}),
			).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
		}

		expect(
			allowed({ fact: "resource.values", operator: "contains", value: "" }, { values: [""] }),
		).toBe(true);
	});

	test("unknown conditional denies match conservatively but known false denies do not", () => {
		const missing: PolicyCondition = {
			fact: "resource.visibility",
			operator: "notEquals",
			value: "public",
		};
		const trueLeaf: PolicyCondition = { fact: "resource.flag", operator: "equals", value: true };
		const falseLeaf: PolicyCondition = { fact: "resource.flag", operator: "equals", value: false };
		const conditions: readonly PolicyCondition[] = [
			missing,
			{ all: [missing, trueLeaf] },
			{ any: [missing, falseLeaf] },
			{ none: [missing, falseLeaf] },
			{ not: missing },
		];

		for (const where of conditions) {
			const policy = definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					member: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{ effect: "deny", permission: "document:read", where },
						],
					},
				},
			});
			const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });
			expect(
				authorization.check({ permission: "document:read", resource: document({ flag: true }) }),
			).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
		}

		const knownFalseDeny = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					member: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{
								effect: "deny",
								permission: "document:read",
								where: { fact: "resource.visibility", operator: "equals", value: "private" },
							},
						],
					},
				},
			}),
		).bind({ subject, assignments: [assignment] });
		expect(
			knownFalseDeny.check({
				permission: "document:read",
				resource: document({ visibility: "public" }),
			}),
		).toMatchObject({ allowed: true, code: "ALLOWED" });

		const malformedFactDeny = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					member: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{
								effect: "deny",
								permission: "document:read",
								where: { fact: "resource.visibility", operator: "startsWith", value: "private" },
							},
						],
					},
				},
			}),
		).bind({ subject, assignments: [assignment] });
		expect(
			malformedFactDeny.check({
				permission: "document:read",
				resource: document({ visibility: 42 }),
			}),
		).toMatchObject({ allowed: false, code: "EXPLICIT_DENY" });
	});
});

describe("v4 strict policy validation", () => {
	const valid = () => ({
		resources: { document: { actions: ["read"] } },
		roles: {
			member: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
		},
	});
	const rejects = (policy: unknown) => expect(() => definePolicy(policy as never)).toThrow();

	test("rejects unknown properties, malformed resource schemas, and invalid action declarations", () => {
		rejects({ ...valid(), unexpected: true });
		rejects({ ...valid(), resources: { document: { actions: ["read"], extra: true } } });
		rejects({ ...valid(), resources: { document: { actions: [] } } });
		rejects({ ...valid(), resources: { document: { actions: ["read", "read"] } } });
		rejects({ ...valid(), resources: { document: { actions: ["*"] } } });
		rejects({ ...valid(), resources: { document: { actions: ["read"], parent: "missing" } } });
		rejects({
			...valid(),
			resources: {
				first: { actions: ["read"], parent: "second" },
				second: { actions: ["read"], parent: "first" },
			},
		});
	});

	test("rejects unknown role shape, scope, inheritance, rules, and field patterns", () => {
		rejects({ ...valid(), roles: { member: { scope: "missing", rules: [] } } });
		rejects({ ...valid(), roles: { member: { scope: "document", rules: [], extra: true } } });
		rejects({
			...valid(),
			roles: { member: { scope: "document", inherits: ["missing"], rules: [] } },
		});
		rejects({
			...valid(),
			roles: {
				parent: { scope: "document", rules: [] },
				child: { scope: "other", inherits: ["parent"], rules: [] },
			},
			resources: { document: { actions: ["read"] }, other: { actions: ["read"] } },
		});
		rejects({
			...valid(),
			roles: {
				first: { scope: "document", inherits: ["second"], rules: [] },
				second: { scope: "document", inherits: ["first"], rules: [] },
			},
		});
		rejects({
			...valid(),
			roles: {
				member: { scope: "document", rules: [{ effect: "allow", permission: "document:write" }] },
			},
		});
		rejects({
			...valid(),
			roles: {
				member: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read", fields: ["__proto__.x"] }],
				},
			},
		});
	});

	test("rejects rules whose resource type is outside the role scope", () => {
		expect(() =>
			definePolicy({
				resources: {
					organization: { actions: ["read"] },
					document: { actions: ["read"], parent: "organization" },
				},
				roles: {
					documentReader: {
						scope: "document",
						rules: [{ effect: "allow", permission: "organization:read" }],
					},
				},
			}),
		).toThrow("Invalid Rolebook policy: rule permission is outside the role scope");
	});

	test("prefixes root snapshot failures like every other policy error", () => {
		expect(() => definePolicy(new Date() as never)).toThrow(
			"Invalid Rolebook policy: values must be plain objects",
		);
	});

	test("rejects a role that inherits a malformed role with a prefixed policy error", () => {
		// Roles are validated in key order: `reader` reads `base` before `base` itself is checked.
		expect(() =>
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: { scope: "document", inherits: ["base"], rules: [] },
					base: null,
				},
			} as never),
		).toThrow("Invalid Rolebook policy: role definition is malformed");
	});

	test("allows all 16 fact segments under each root and rejects a seventeenth", () => {
		const nested = (depth: number) => {
			let data: Record<string, unknown> = { a: true };
			for (let index = 1; index < depth; index++) data = { a: data };
			return data;
		};
		for (const root of ["subject", "resource", "context"] as const) {
			const policyAt = (depth: number) =>
				policyFor({
					fact: `${root}.${Array(depth).fill("a").join(".")}`,
					operator: "equals",
					value: true,
				});
			expect(() => policyAt(17)).toThrow("Invalid Rolebook policy");
			for (const depth of [15, 16]) {
				const attributes = nested(depth);
				const bound = createAuthorizer(policyAt(depth)).bind({
					subject: { ...subject, attributes },
					assignments: [assignment],
					context: attributes,
				});
				for (const resource of [
					document(attributes),
					trustedResource(assignment.scope.resource, [], attributes),
				]) {
					expect(bound.check({ permission: "document:read", resource }).code).toBe("ALLOWED");
				}
			}
		}
		const authorizer = createAuthorizer(
			policyFor({ fact: "subject.a", operator: "equals", value: true }),
		);
		const request = { permission: "document:read" as const, resource: document() };
		const input = { subject, assignments: [assignment] };
		const attributes = nested(17);
		expect(
			authorizer.bind({ ...input, subject: { ...subject, attributes } }).check(request).code,
		).toBe("INVALID_SUBJECT");
		expect(authorizer.bind({ ...input, context: attributes }).check(request).code).toBe(
			"INVALID_REQUEST",
		);
		expect(authorizer.bind(input).check({ ...request, resource: document(attributes) }).code).toBe(
			"RESOURCE_MISMATCH",
		);
		expect(() => trustedResource(assignment.scope.resource, [], attributes)).toThrow(
			"maximum depth",
		);
	});

	test("accepts exact condition node and depth boundaries and rejects the next value", () => {
		const leaf = (): PolicyCondition => ({
			fact: "resource.value",
			operator: "equals",
			value: true,
		});
		const leaves = (count: number): PolicyCondition[] => Array.from({ length: count }, leaf);
		const nestedNot = (depth: number): PolicyCondition => {
			let condition = leaf();
			for (let index = 0; index < depth; index++) condition = { not: condition };
			return condition;
		};
		const nestedLiteral = (depth: number): Record<string, unknown> => {
			let current: Record<string, unknown> = {};
			for (let index = 0; index < depth; index++) current = { next: current };
			return current;
		};
		const nestedAll = (depth: number, value: unknown = true): PolicyCondition => {
			let condition: PolicyCondition = {
				fact: "resource.value",
				operator: "equals",
				value: value as never,
			};
			for (let index = 0; index < depth; index++) condition = { all: [condition] };
			return condition;
		};

		expect(() => policyFor({ all: leaves(255) })).not.toThrow();
		expect(() => policyFor({ all: leaves(256) })).toThrow(
			"Invalid Rolebook policy: condition is malformed",
		);
		expect(() => policyFor(nestedNot(16))).not.toThrow();
		expect(() => policyFor(nestedNot(17))).toThrow(
			"Invalid Rolebook policy: condition is malformed",
		);
		expect(() => policyFor(nestedAll(16, nestedLiteral(16)))).not.toThrow();
		expect(() => policyFor(nestedAll(17))).toThrow(
			"Invalid Rolebook policy: condition is malformed",
		);
	});

	test("rejects invalid condition operators, literal shapes, and condition bounds", () => {
		for (const where of [
			{ fact: "resource.value", operator: "unknown", value: true },
			{ fact: "resource.value", operator: "oneOf", value: [] },
			{ fact: "resource.value", operator: "sizeEquals", value: -1 },
			{ fact: "resource.value", operator: "startsWith", value: 1 },
			{ fact: "resource.value", operator: "sizeEquals", value: "1" },
			{ fact: "resource.value", operator: "greaterThan", value: { invalid: true } },
			{ fact: "resource.__proto__", operator: "equals", value: true },
			{ fact: "resource.value", operator: "equals", value: { extra: new Date() } },
		] as unknown[]) {
			rejects({
				...valid(),
				roles: {
					member: {
						scope: "document",
						rules: [{ effect: "allow", permission: "document:read", where }],
					},
				},
			});
		}
		const leaves = (count: number): PolicyCondition[] =>
			Array.from({ length: count }, () => ({
				fact: "resource.value",
				operator: "equals",
				value: true,
			}));
		const atLimit: PolicyCondition = { all: leaves(255) };
		const overLimit: PolicyCondition = { all: leaves(256) };
		expect(() => policyFor(atLimit)).not.toThrow();
		rejects({
			...valid(),
			roles: {
				member: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read", where: overLimit }],
				},
			},
		});

		expect(() =>
			policyFor({
				fact: "resource.value",
				operator: "equals",
				value: Array.from({ length: 129 }, () => true),
			}),
		).toThrow("Invalid Rolebook policy: arrays must be dense and bounded");
	});

	test("keeps policy names strict while IDs remain an opaque runtime concern", () => {
		for (const policy of [
			{ ...valid(), resources: { "1document": { actions: ["read"] } } },
			{ ...valid(), resources: { document: { actions: ["1read"] } } },
			{ ...valid(), roles: { "1member": { scope: "document", rules: [] } } },
			{
				...valid(),
				roles: {
					member: {
						scope: "document",
						rules: [{ effect: "allow", permission: "document:read", fields: ["1field"] }],
					},
				},
			},
			{
				...valid(),
				roles: {
					member: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "resource.1field", operator: "equals", value: true },
							},
						],
					},
				},
			},
		])
			rejects(policy);
	});
});
