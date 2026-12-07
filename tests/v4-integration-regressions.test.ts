import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, type PolicyCondition, trustedResource } from "../src";
import { compilePolicy } from "../src/internal/policy";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read"] },
	},
	roles: {
		member: { scope: "workspace", rules: [{ effect: "allow", permission: "document:*" }] },
	},
});

const subject = { type: "user", id: "user_1" } as const;
const assignments = [
	{
		subject,
		role: "member" as const,
		scope: {
			resource: { type: "workspace", id: "workspace_1" },
			appliesTo: "descendants" as const,
		},
	},
];
const resource = (attributes: Record<string, unknown> = {}) => ({
	ref: { type: "document", id: "document_1" },
	ancestors: [{ type: "workspace", id: "workspace_1" }],
	attributes,
});

describe("v4 integration regressions", () => {
	test("declared permission validation precedes wildcard rule matching", () => {
		const authorization = createAuthorizer(policy).bind({ subject, assignments });
		const decision = authorization.check({
			permission: "document:delete" as "document:read",
			resource: resource(),
		});
		expect(decision).toMatchObject({ allowed: false, code: "INVALID_REQUEST" });
	});

	test("rules match on both the resource type and the action of their permission", () => {
		const scoped = definePolicy({
			resources: {
				workspace: { actions: ["read", "update"] },
				document: { parent: "workspace", actions: ["read", "update"] },
			},
			roles: {
				member: {
					scope: "workspace",
					rules: [
						{ effect: "allow", permission: "workspace:update" },
						{ effect: "allow", permission: "document:read" },
					],
				},
				editor: { scope: "workspace", rules: [{ effect: "allow", permission: "document:*" }] },
			},
		});
		const compiledRules = compilePolicy(scoped).roles.get("editor");
		expect(compiledRules).toMatchObject([
			{ permission: "document:*", resourceType: "document", action: "*" },
		]);
		const workspace = trustedResource({ type: "workspace", id: "workspace_1" });
		const document = trustedResource({ type: "document", id: "document_1" }, [
			{ type: "workspace", id: "workspace_1" },
		]);
		const decide = (role: "member" | "editor", permission: string, target: typeof document) =>
			createAuthorizer(scoped)
				.bind({
					subject,
					assignments: [
						{
							subject,
							role,
							scope: {
								resource: { type: "workspace", id: "workspace_1" },
								appliesTo: "descendants",
							},
						},
					],
				})
				.check({ permission: permission as "document:read", resource: target });

		expect(decide("member", "workspace:update", workspace)).toMatchObject({
			code: "ALLOWED",
			matched: { permission: "workspace:update" },
		});
		expect(decide("member", "document:update", document).code).toBe("NOT_GRANTED");
		expect(decide("member", "document:read", document)).toMatchObject({
			code: "ALLOWED",
			matched: { permission: "document:read" },
		});
		expect(decide("member", "workspace:read", workspace).code).toBe("NOT_GRANTED");
		expect(decide("editor", "document:update", document)).toMatchObject({
			code: "ALLOWED",
			matched: { permission: "document:*" },
		});
		expect(decide("editor", "workspace:update", workspace).code).toBe("NOT_GRANTED");
	});

	test("unknown condition values cannot turn not or none into grants", () => {
		const conditions: readonly PolicyCondition[] = [
			{ not: { fact: "resource.missing", operator: "equals" as const, value: true } },
			{ none: [{ fact: "resource.missing", operator: "equals" as const, value: true }] },
		];
		for (const where of conditions) {
			const guarded = definePolicy({
				resources: {
					workspace: { actions: ["read"] },
					document: { parent: "workspace", actions: ["read"] },
				},
				roles: {
					member: {
						scope: "workspace",
						rules: [{ effect: "allow", permission: "document:read", where }],
					},
				},
			});
			expect(
				createAuthorizer(guarded).bind({ subject, assignments }).check({
					permission: "document:read",
					resource: resource(),
				}).allowed,
			).toBe(false);
		}
	});

	test("field glob matching remains bounded with recursive wildcards", () => {
		const authorization = createAuthorizer(
			definePolicy({
				resources: { document: { actions: ["read"] } },
				roles: {
					member: {
						scope: "document",
						rules: [
							{
								effect: "allow",
								permission: "document:read",
								fields: [Array(15).fill("**").join(".")],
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
					role: "member",
					scope: { resource: { type: "document", id: "document_1" }, appliesTo: "self" },
				},
			],
		});
		expect(
			authorization.check({
				permission: "document:read",
				resource: { ref: { type: "document", id: "document_1" }, ancestors: [], attributes: {} },
				field: Array(15).fill("part").join("."),
			}).allowed,
		).toBe(true);
	});

	test("context must be plain and trustedResource is deeply immutable", () => {
		const authorization = createAuthorizer(policy).bind({
			subject,
			assignments,
			context: [] as unknown as Record<string, unknown>,
		});
		expect(authorization.check({ permission: "document:read", resource: resource() }).code).toBe(
			"INVALID_REQUEST",
		);

		const trusted = trustedResource(
			{ type: "document", id: "document_1" },
			[{ type: "workspace", id: "workspace_1" }],
			{ nested: { value: 1 } },
		);
		expect(Object.isFrozen(trusted)).toBe(true);
		expect(Object.isFrozen(trusted.attributes.nested)).toBe(true);
	});
});
