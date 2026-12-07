import { describe, expect, test } from "bun:test";
import {
	check,
	createAuthorizer,
	definePolicy,
	diffPolicies,
	PolicyError,
	type PolicyErrorCode,
} from "../src";

const subject = { type: "user", id: "user-1" } as const;
const request = {
	subject,
	assignments: [
		{
			subject,
			role: "member",
			scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
		},
	],
	permission: "document:read",
	resource: {
		ref: { type: "document", id: "document-1" },
		ancestors: [],
		attributes: { ownerId: "user-1", tags: ["a"] },
	},
};

/** An allow-everything role with one deny whose condition compares an attribute to `value`. */
const denyPolicy = (value: unknown, operator = "equals") => ({
	resources: { document: { actions: ["read"] } },
	roles: {
		member: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{
					effect: "deny",
					permission: "document:read",
					where: { fact: "resource.ownerId", operator, value },
				},
			],
		},
	},
});

function policyError(run: () => unknown): PolicyError {
	try {
		run();
	} catch (error) {
		if (error instanceof PolicyError) return error;
		throw new Error(`expected a PolicyError, got ${String(error)}`);
	}
	throw new Error("expected a PolicyError, nothing was thrown");
}

describe("mistyped fact references in condition operands", () => {
	test("a valid fact reference resolves and the deny applies", () => {
		expect(check(denyPolicy({ fact: "subject.id" }) as never, request as never).code).toBe(
			"EXPLICIT_DENY",
		);
	});

	test("an operand object with a fact key that is not a valid reference fails compilation", () => {
		for (const value of [
			{ fact: "subjct.id" },
			{ fact: "subject" },
			{ fact: "subject.1bad" },
			{ fact: "subject.__proto__" },
			{ fact: 1 },
			{ fact: null },
			{ fact: "subject.id", extra: true },
		]) {
			const policy = denyPolicy(value);
			const error = policyError(() => definePolicy(policy as never));
			expect(error.code).toBe("MALFORMED_CONDITION");
			expect(error.message).toContain("fact reference");
			expect(error.location).toEqual({ role: "member", rule: 1, condition: "/where" });
			// Every entry point compiles the same way, so none of them can evaluate the rule as a literal.
			expect(() => createAuthorizer(policy as never)).toThrow(PolicyError);
			expect(() => check(policy as never, request as never)).toThrow(PolicyError);
			expect(() => diffPolicies(policy as never, policy as never)).toThrow(PolicyError);
		}
	});

	test("fact keys are rejected inside array and object literals, where references never resolve", () => {
		for (const [operator, value, path] of [
			["oneOf", [{ fact: "subject.id" }], "/where"],
			["oneOf", ["user-2", { fact: "subjct.id" }], "/where"],
			["containsAll", [[{ fact: "subject.id" }]], "/where"],
			["equals", { nested: { fact: "subject.id" } }, "/where"],
			["equals", { list: [{ deeper: { fact: "context.x" } }] }, "/where"],
		] as const) {
			const error = policyError(() => definePolicy(denyPolicy(value, operator) as never));
			expect(error.code).toBe("MALFORMED_CONDITION");
			expect(error.location.condition).toBe(path);
		}
	});

	test("ordinary object and array literals without a fact key still compile and compare", () => {
		for (const value of [
			{ label: "x", nested: { facts: ["subject.id"], factual: true } },
			[{ kind: "a" }, { kind: "b" }],
			{},
			[],
		]) {
			const operator = Array.isArray(value) && value.length > 0 ? "oneOf" : "equals";
			expect(() => definePolicy(denyPolicy(value, operator) as never)).not.toThrow();
		}
		expect(check(denyPolicy(["user-2", "user-1"], "oneOf") as never, request as never).code).toBe(
			"EXPLICIT_DENY",
		);
	});

	test("the error names the rule and the condition node", () => {
		const error = policyError(() =>
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					reader: { scope: "document", rules: [{ effect: "allow", permission: "document:read" }] },
					member: {
						scope: "document",
						rules: [
							{ effect: "allow", permission: "document:read" },
							{
								effect: "deny",
								permission: "document:read",
								where: {
									all: [
										{ fact: "resource.ownerId", operator: "exists" },
										{
											not: {
												fact: "resource.ownerId",
												operator: "equals",
												value: { fact: "user.id" },
											},
										},
									],
								},
							},
						],
					},
				},
			} as never),
		);
		expect(error.location).toEqual({ role: "member", rule: 1, condition: "/where/all/1/not" });
		expect(error.message).toBe(
			'Invalid Rolebook policy: condition operand has a "fact" key but is not a valid fact reference (role "member", rule 1, condition /where/all/1/not)',
		);
	});
});

describe("policy errors carry a stable code and a location", () => {
	const resources = { document: { actions: ["read"] } } as const;

	test("malformed rules, roles, and resources name where they are", () => {
		const cases: readonly [unknown, PolicyErrorCode, string, PolicyError["location"]][] = [
			[
				{
					resources,
					roles: {
						member: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:read" }, { effect: "maybe" }],
						},
					},
				},
				"MALFORMED_RULE",
				'Invalid Rolebook policy: rule is malformed (role "member", rule 1)',
				{ role: "member", rule: 1 },
			],
			[
				{
					resources,
					roles: {
						member: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:write" }],
						},
					},
				},
				"MALFORMED_RULE",
				'Invalid Rolebook policy: rule permission is not declared (resource "document", role "member", rule 0)',
				{ resource: "document", role: "member", rule: 0 },
			],
			[
				{
					resources,
					roles: {
						member: {
							scope: "document",
							rules: [{ effect: "allow", permission: "document:read", fields: [] }],
						},
					},
				},
				"MALFORMED_RULE",
				'Invalid Rolebook policy: rule fields are malformed (role "member", rule 0)',
				{ role: "member", rule: 0 },
			],
			[
				{ resources, roles: { member: { scope: "missing", rules: [] } } },
				"MALFORMED_ROLE",
				'Invalid Rolebook policy: role definition is malformed (role "member")',
				{ role: "member" },
			],
			[
				{
					resources,
					roles: {
						a: { scope: "document", inherits: ["b"], rules: [] },
						b: { scope: "document", inherits: ["a"], rules: [] },
					},
				},
				"MALFORMED_ROLE",
				'Invalid Rolebook policy: role inheritance contains a cycle (role "a")',
				{ role: "a" },
			],
			[
				{ resources: { document: { actions: [] } }, roles: {} },
				"MALFORMED_RESOURCE",
				'Invalid Rolebook policy: resource definition is malformed (resource "document")',
				{ resource: "document" },
			],
			[
				{ resources, roles: {}, extra: true },
				"MALFORMED_POLICY",
				"Invalid Rolebook policy: policy requires resources and roles",
				{},
			],
			[
				{ resources, roles: {} },
				"MALFORMED_ROLE",
				"Invalid Rolebook policy: roles are malformed",
				{},
			],
		];
		for (const [policy, code, message, location] of cases) {
			const error = policyError(() => definePolicy(policy as never));
			expect(error).toBeInstanceOf(Error);
			expect(error.name).toBe("PolicyError");
			expect(error.code).toBe(code);
			expect(error.message).toBe(message);
			expect(error.location).toEqual(location);
			expect(Object.isFrozen(error.location)).toBe(true);
		}
	});

	test("the three capacity limits each have their own code and keep their message text", () => {
		const roleCount = policyError(() =>
			definePolicy({
				resources,
				roles: Object.fromEntries(
					Array.from({ length: 129 }, (_, index) => [
						`role${index}`,
						{ scope: "document", rules: [] },
					]),
				),
			} as never),
		);
		expect(roleCount.code).toBe("TOO_MANY_ROLES");
		expect(roleCount.message).toContain("roles are malformed");
		const resourceCount = policyError(() =>
			definePolicy({
				resources: Object.fromEntries(
					Array.from({ length: 129 }, (_, index) => [`resource${index}`, { actions: ["read"] }]),
				),
				roles: { member: { scope: "resource0", rules: [] } },
			} as never),
		);
		expect(resourceCount.code).toBe("MALFORMED_RESOURCE");
		expect(resourceCount.message).toBe("Invalid Rolebook policy: resources are malformed");
		// The extra snapshot key admits only these two maps: any other object still fails its shape.
		expect(
			policyError(() =>
				definePolicy({
					resources,
					roles: {
						member: {
							scope: "document",
							rules: [],
							...Object.fromEntries(Array.from({ length: 126 }, (_, index) => [`k${index}`, 1])),
						},
					},
				} as never),
			).code,
		).toBe("MALFORMED_ROLE");

		const rule = { effect: "allow", permission: "document:read" };
		const rules = Array.from({ length: 256 }, () => rule);
		const directRoles = Object.fromEntries(
			Array.from({ length: 17 }, (_, index) => [`role${index}`, { scope: "document", rules }]),
		);
		const totalRules = policyError(() => definePolicy({ resources, roles: directRoles } as never));
		expect(totalRules.code).toBe("TOO_MANY_RULES");
		expect(totalRules.message).toContain("too many rules");
		expect(totalRules.location).toEqual({ role: "role16" });

		const chain: Record<string, unknown> = {};
		for (let index = 0; index < 128; index++)
			chain[`role${index}`] = {
				scope: "document",
				...(index === 0 ? {} : { inherits: [`role${index - 1}`] }),
				rules: index === 0 || index === 127 ? Array.from({ length: 129 }, () => rule) : [],
			};
		const compiled = policyError(() => definePolicy({ resources, roles: chain } as never));
		expect(compiled.code).toBe("COMPILED_LIMIT_EXCEEDED");
		expect(compiled.message).toContain("compiled");
		expect(compiled.message).toContain("limit");
		expect(compiled.location).toEqual({ role: "role127" });

		expect(new Set([roleCount.code, totalRules.code, compiled.code]).size).toBe(3);
	});

	test("snapshot failures of the policy value are malformed-policy errors", () => {
		const error = policyError(() => definePolicy(new Date() as never));
		expect(error.code).toBe("MALFORMED_POLICY");
		expect(error.message).toBe("Invalid Rolebook policy: values must be plain objects");
	});

	test("condition snapshot failures name the rule", () => {
		const error = policyError(() =>
			definePolicy({
				resources,
				roles: {
					member: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								// Within the policy envelope's array bound, beyond a condition literal's.
								where: {
									fact: "resource.value",
									operator: "oneOf",
									value: Array.from({ length: 129 }, () => true),
								},
							},
						],
					},
				},
			} as never),
		);
		expect(error.code).toBe("MALFORMED_CONDITION");
		expect(error.location).toEqual({ role: "member", rule: 0, condition: "/where" });
	});
});
