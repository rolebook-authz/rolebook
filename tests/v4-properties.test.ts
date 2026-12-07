import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, type PolicyRule } from "../src";

const resources = {
	workspace: { actions: ["read"] },
	document: { parent: "workspace", actions: ["read"] },
} as const;

const subject = { type: "user", id: "user-1" } as const;
type DocumentRule = PolicyRule<"document:read">;
const scope = {
	resource: { type: "workspace", id: "workspace-1" },
	appliesTo: "descendants" as const,
};
const assignment = { subject, role: "member" as const, scope };

const documentResource = (attributes: Record<string, unknown> = {}) => ({
	ref: { type: "document", id: "document-1" },
	ancestors: [{ type: "workspace", id: "workspace-1" }],
	attributes,
});

const policyWithRules = (rules: readonly DocumentRule[]) =>
	definePolicy({
		resources,
		roles: { member: { scope: "workspace", rules: [...rules] } },
	});

describe("v4 bounded decision properties", () => {
	test("cyclic, deeply nested, and oversized runtime facts deny without throwing", () => {
		const policy = policyWithRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "resource.payload", operator: "notEquals", value: { expected: true } },
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		let deep: Record<string, unknown> = { leaf: true };
		for (let index = 0; index < 1_000; index++) deep = { child: deep };
		const oversized = Array.from({ length: 20_000 }, (_, index) => index);

		for (const payload of [cyclic, deep, oversized]) {
			expect(() => {
				const decision = authorization.check({
					permission: "document:read",
					resource: documentResource({ payload }),
				});
				expect(decision.allowed).toBe(false);
			}).not.toThrow();
		}
	});

	test("resource input is not frozen or mutated while evaluating a request", () => {
		const policy = policyWithRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "resource.owner", operator: "equals", value: "user-1" },
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });
		const resource = documentResource({ owner: "user-1", nested: { value: 1 } });
		const before = structuredClone(resource);

		expect(authorization.check({ permission: "document:read", resource }).allowed).toBe(true);
		expect(resource).toEqual(before);
		expect(Object.isFrozen(resource)).toBe(false);
		expect(Object.isFrozen(resource.attributes)).toBe(false);
	});

	test("array accessors are denied without invoking an exception outside the decision boundary", () => {
		const policy = policyWithRules([
			{
				effect: "allow",
				permission: "document:read",
				where: { fact: "resource.tags", operator: "contains", value: "visible" },
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });
		const tags: string[] = [];
		Object.defineProperty(tags, "0", {
			enumerable: true,
			get: () => {
				throw new Error("hostile array accessor");
			},
		});
		tags.length = 1;

		expect(() => {
			const decision = authorization.check({
				permission: "document:read",
				resource: documentResource({ tags }),
			});
			expect(decision.allowed).toBe(false);
		}).not.toThrow();
	});

	test("deep equality remains correct for repeated sibling object shapes", () => {
		const policy = policyWithRules([
			{
				effect: "allow",
				permission: "document:read",
				where: {
					fact: "resource.payload",
					operator: "equals",
					value: { first: { value: 1 }, second: { value: 1 } },
				},
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });

		expect(
			authorization.check({
				permission: "document:read",
				resource: documentResource({ payload: { first: { value: 1 }, second: { value: 1 } } }),
			}).allowed,
		).toBe(true);
	});

	test("single- and recursive-wildcard field patterns retain their distinct boundaries", () => {
		const policy = policyWithRules([
			{
				effect: "allow",
				permission: "document:read",
				fields: ["metadata.*", "profile.**"],
			},
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });

		for (const field of ["metadata.visibility", "profile", "profile.preferences.theme"]) {
			expect(
				authorization.check({ permission: "document:read", resource: documentResource(), field })
					.allowed,
			).toBe(true);
		}
		expect(
			authorization.check({
				permission: "document:read",
				resource: documentResource(),
				field: "metadata.visibility.level",
			}).allowed,
		).toBe(false);
	});

	test("check and explain have identical decisions while explanation traces stay bounded", () => {
		const noisyRules: DocumentRule[] = Array.from({ length: 80 }, (_, index) => ({
			effect: "allow",
			permission: "document:read",
			where: {
				fact: "context.never",
				operator: "equals",
				value: `no-${index}`,
			},
		}));
		const policy = policyWithRules([
			...noisyRules,
			{ effect: "allow", permission: "document:read" },
		]);
		const authorization = createAuthorizer(policy).bind({ subject, assignments: [assignment] });
		const request = { permission: "document:read" as const, resource: documentResource() };
		const decision = authorization.check(request);
		const explanation = authorization.explain(request);

		expect(explanation.allowed).toBe(decision.allowed);
		expect(explanation.code).toBe(decision.code);
		expect(explanation.trace).toHaveLength(64);
		expect(explanation.traceTruncated).toBe(true);
		expect(Object.isFrozen(explanation)).toBe(true);
		expect(Object.isFrozen(explanation.trace)).toBe(true);
		expect(explanation.trace.every((entry) => entry.outcome === "not_matched")).toBe(true);
	});

	test("assignment order and duplicates do not change an authorization result", () => {
		const policy = policyWithRules([{ effect: "allow", permission: "document:read" }]);
		const duplicate = {
			...assignment,
			scope: { ...assignment.scope, resource: { ...assignment.scope.resource } },
		};
		const request = { permission: "document:read" as const, resource: documentResource() };

		const single = createAuthorizer(policy)
			.bind({ subject, assignments: [assignment] })
			.check(request);
		const duplicated = createAuthorizer(policy)
			.bind({ subject, assignments: [assignment, duplicate] })
			.check(request);
		const reversed = createAuthorizer(policy)
			.bind({ subject, assignments: [duplicate, assignment] })
			.check(request);

		expect(duplicated).toMatchObject({ allowed: single.allowed, code: single.code });
		expect(reversed).toMatchObject({ allowed: single.allowed, code: single.code });
	});
});
