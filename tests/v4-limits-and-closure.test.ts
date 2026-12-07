import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "../src";

const resource = trustedResource({ type: "document", id: "document-1" });
const subject = { type: "user", id: "user-1" } as const;

type DocumentRule = { effect: "allow" | "deny"; permission: "document:read" };

const documentPolicy = (rules: readonly DocumentRule[]) => ({
	resources: { document: { actions: ["read"] } } as const,
	roles: { member: { scope: "document" as const, rules } },
});

describe("v4 documented hard limits", () => {
	test("accepts action, rule, role, and resource-definition boundaries and rejects the next value", () => {
		const actions = Array.from({ length: 128 }, (_, index) => `action${index}`);
		expect(() =>
			definePolicy({
				resources: { document: { actions } },
				roles: { member: { scope: "document", rules: [] } },
			}),
		).not.toThrow();
		expect(() =>
			definePolicy({
				resources: { document: { actions: [...actions, "overflow"] } },
				roles: { member: { scope: "document", rules: [] } },
			}),
		).toThrow();

		const rules: DocumentRule[] = Array.from({ length: 256 }, () => ({
			effect: "allow",
			permission: "document:read",
		}));
		expect(() => definePolicy(documentPolicy(rules))).not.toThrow();
		const firstRule = rules[0];
		if (!firstRule) throw new Error("expected a generated rule");
		expect(() => definePolicy(documentPolicy([...rules, firstRule]))).toThrow();

		const roles: Record<string, { scope: "document"; rules: never[] }> = Object.fromEntries(
			Array.from({ length: 128 }, (_, index) => [`role${index}`, { scope: "document", rules: [] }]),
		);
		expect(() =>
			definePolicy({ resources: { document: { actions: ["read"] } }, roles }),
		).not.toThrow();
		expect(() =>
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: { ...roles, overflow: { scope: "document", rules: [] } },
			}),
		).toThrow();

		const resourceDefinitions: Record<string, { actions: readonly ["read"] }> = Object.fromEntries(
			Array.from({ length: 128 }, (_, index) => [`resource${index}`, { actions: ["read"] }]),
		);
		expect(() =>
			definePolicy({
				resources: resourceDefinitions,
				roles: { member: { scope: "resource0", rules: [] } },
			}),
		).not.toThrow();
		const overflowingResourceDefinitions: Record<string, { actions: readonly ["read"] }> = {
			...resourceDefinitions,
			overflow: { actions: ["read"] },
		};
		expect(() =>
			definePolicy({
				resources: overflowingResourceDefinitions,
				roles: { member: { scope: "resource0", rules: [] } },
			}),
		).toThrow();
	});

	test("accepts the assignment boundary and fails closed above it", () => {
		const policy = definePolicy(documentPolicy([{ effect: "allow", permission: "document:read" }]));
		const assignments = Array.from({ length: 256 }, () => ({
			subject,
			role: "member" as const,
			scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" as const },
		}));
		expect(
			createAuthorizer(policy)
				.bind({ subject, assignments })
				.check({ permission: "document:read", resource }).allowed,
		).toBe(true);
		const firstAssignment = assignments[0];
		if (!firstAssignment) throw new Error("expected a generated assignment");
		expect(
			createAuthorizer(policy)
				.bind({ subject, assignments: [...assignments, firstAssignment] })
				.check({ permission: "document:read", resource }).code,
		).toBe("INVALID_ASSIGNMENT");
	});

	test("accepts the ancestry boundary and rejects the next entry", () => {
		const reference = { type: "document", id: "document-1" };
		const ancestors = Array.from({ length: 16 }, (_, index) => ({
			type: `resource${index}`,
			id: `resource-${index}`,
		}));

		expect(() => trustedResource(reference, ancestors)).not.toThrow();
		expect(() =>
			trustedResource(reference, [...ancestors, { type: "overflow", id: "overflow-resource" }]),
		).toThrow();

		const parentChain = (ancestorCount: number) =>
			Object.fromEntries(
				Array.from({ length: ancestorCount + 1 }, (_, index) => [
					`resource${index}`,
					{
						actions: ["read"] as const,
						...(index < ancestorCount ? { parent: `resource${index + 1}` } : {}),
					},
				]),
			);
		expect(() =>
			definePolicy({
				resources: parentChain(16),
				roles: { member: { scope: "resource16", rules: [] } },
			}),
		).not.toThrow();
		expect(() =>
			definePolicy({
				resources: parentChain(17),
				roles: { member: { scope: "resource17", rules: [] } },
			}),
		).toThrow("Invalid Rolebook policy: resource parent chain exceeds the ancestry limit");
	});

	test("accepts exactly 4,096 direct rules and rejects the next rule", () => {
		const rule = { effect: "allow" as const, permission: "document:read" as const };
		const rules = Array.from({ length: 256 }, () => ({ ...rule }));
		const roles: Record<string, { scope: "document"; rules: typeof rules }> = Object.fromEntries(
			Array.from({ length: 16 }, (_, index) => [`role${index}`, { scope: "document", rules }]),
		);

		expect(() =>
			definePolicy({ resources: { document: { actions: ["read"] } }, roles }),
		).not.toThrow();
		expect(() =>
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: { ...roles, overflow: { scope: "document", rules: [rule] } },
			}),
		).toThrow("Invalid Rolebook policy: policy has too many rules");
	});

	test("checks the weight of recursively expanded parents before visiting later parents", () => {
		const rules = Array.from({ length: 256 }, () => ({
			effect: "allow" as const,
			permission: "document:read" as const,
		}));
		const roles = Object.fromEntries(
			Array.from({ length: 65 }, (_, index) => [
				`r${index}`,
				{
					scope: "document" as const,
					rules: index === 0 ? rules : [],
					inherits: index ? [`r${index - 1}`] : [],
				},
			]),
		);
		const graph: Record<string, { scope: "document"; rules: typeof rules; inherits: string[] }> = {
			root: { scope: "document", rules: [], inherits: ["r64", "cycle"] },
			...roles,
			cycle: { scope: "document", rules: [], inherits: ["cycle"] },
		};
		expect(() =>
			definePolicy({ resources: { document: { actions: ["read"] } }, roles: graph }),
		).toThrow("compiled complexity limit");
	});

	test("optional authorization inputs and compiled rules ignore prototype properties", () => {
		const ref = resource.ref;
		const group = { type: "group", id: "editors" };
		const assignment = {
			subject,
			role: "member" as const,
			scope: { resource: ref, appliesTo: "self" as const },
		};
		const binding = { subject, assignments: [assignment] };
		const request = { permission: "document:read" as const, resource };
		const checkContext = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					member: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								where: { fact: "context.enabled", operator: "equals", value: true },
							},
						],
					},
				},
			}),
		);
		const checkRole = createAuthorizer(
			definePolicy(documentPolicy([{ effect: "allow", permission: "document:read" }])),
		);
		const checkDeny = createAuthorizer(
			definePolicy(
				documentPolicy([
					{ effect: "allow", permission: "document:read" },
					{ effect: "deny", permission: "document:read" },
				]),
			),
		);
		function withInherited(key: string, value: unknown, check: () => void) {
			const original = Object.getOwnPropertyDescriptor(Object.prototype, key);
			try {
				Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
				check();
			} finally {
				if (original) Object.defineProperty(Object.prototype, key, original);
				else Reflect.deleteProperty(Object.prototype, key);
			}
		}
		withInherited("context", { enabled: true }, () =>
			expect(checkContext.bind(binding).check(request).allowed).toBe(false),
		);
		withInherited("principals", [group], () =>
			expect(
				checkRole.bind({ subject, assignments: [{ ...assignment, subject: group }] }).check(request)
					.allowed,
			).toBe(false),
		);
		const accessorSubject = Object.defineProperty({ type: "user" }, "id", {
			get: () => "unused",
			enumerable: true,
		});
		withInherited("value", subject.id, () =>
			expect(
				checkRole.bind({ ...binding, subject: accessorSubject } as never).check(request).code,
			).toBe("INVALID_SUBJECT"),
		);
		withInherited("input", binding, () =>
			expect(checkRole.bind({} as never).check(request).allowed).toBe(false),
		);
		withInherited("where", { fact: "context.enabled", operator: "equals", value: false }, () =>
			expect(checkDeny.bind({ ...binding, context: { enabled: true } }).check(request).code).toBe(
				"EXPLICIT_DENY",
			),
		);
		// An inherited `operand` must never turn a literal comparison into a fact-vs-fact tautology.
		withInherited(
			"operand",
			{ fact: "context.enabled", root: "context", segments: ["enabled"] },
			() => {
				const decision = checkContext
					.bind({ ...binding, context: { enabled: false } })
					.check(request);
				expect(decision.allowed).toBe(false);
				expect(decision.code).toBe("NOT_GRANTED");
			},
		);
		// A sparse array with an extra own key must never pick up an inherited index descriptor.
		const sparse = new Array(1) as unknown[];
		Object.defineProperty(sparse, "extra", { value: 1, enumerable: true, configurable: true });
		withInherited(
			"0",
			{ value: assignment, enumerable: true, configurable: true, writable: true },
			() =>
				expect(checkRole.bind({ subject, assignments: sparse as never }).check(request).code).toBe(
					"INVALID_ASSIGNMENT",
				),
		);
	});

	test("accepts exactly 16,384 compiled rule weight and rejects the next rule", () => {
		const inheritedRules = Array.from({ length: 128 }, () => ({
			effect: "allow" as const,
			permission: "document:read" as const,
		}));
		const roles: Record<
			string,
			{
				scope: "document";
				inherits?: string[];
				rules: { effect: "allow"; permission: "document:read" }[];
			}
		> = {};
		for (let index = 0; index < 128; index++) {
			roles[`role${index}`] = {
				scope: "document",
				...(index === 0 ? {} : { inherits: [`role${index - 1}`] }),
				rules: index === 0 ? inheritedRules : [],
			};
		}

		expect(() =>
			definePolicy({ resources: { document: { actions: ["read"] } }, roles }),
		).not.toThrow();
		const overflowingRoles = structuredClone(roles);
		const lastRole = overflowingRoles.role127;
		if (!lastRole) throw new Error("expected the final generated role");
		lastRole.rules.push({ effect: "allow", permission: "document:read" });
		expect(() =>
			definePolicy({ resources: { document: { actions: ["read"] } }, roles: overflowingRoles }),
		).toThrow("Invalid Rolebook policy: policy exceeds the compiled complexity limit");
	});
});

describe("v4 inheritance and glob closure", () => {
	test("compiles a long same-scope inheritance chain into a deterministic bounded decision", () => {
		const roles: Record<
			string,
			{
				scope: "document";
				inherits?: string[];
				rules: { effect: "allow"; permission: "document:read" }[];
			}
		> = {};
		for (let index = 0; index < 128; index++) {
			roles[`role${index}`] = {
				scope: "document",
				...(index === 0 ? {} : { inherits: [`role${index - 1}`] }),
				rules: [{ effect: "allow", permission: "document:read" }],
			};
		}
		const policy = definePolicy({ resources: { document: { actions: ["read"] } }, roles });
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				{
					subject,
					role: "role127",
					scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
				},
			],
		});
		const explanation = authorization.explain({ permission: "document:read", resource });

		expect(explanation).toMatchObject({ allowed: true, code: "ALLOWED" });
		expect(explanation.trace.length).toBeLessThanOrEqual(64);
		expect(explanation.traceTruncated).toBe(false);
	});

	test("recursive glob evaluation remains a bounded boolean decision", () => {
		const policy = definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				member: {
					scope: "document",
					rules: [{ effect: "allow", permission: "document:read", fields: ["**.leaf"] }],
				},
			},
		});
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments: [
				{
					subject,
					role: "member",
					scope: { resource: { type: "document", id: "document-1" }, appliesTo: "self" },
				},
			],
		});
		const deepField = `${Array.from({ length: 15 }, (_, index) => `level${index}`).join(".")}.leaf`;

		expect(
			authorization.check({ permission: "document:read", resource, field: deepField }).allowed,
		).toBe(true);
		expect(
			authorization.check({
				permission: "document:read",
				resource,
				field: deepField.replace("leaf", "other"),
			}).allowed,
		).toBe(false);
	});
});
