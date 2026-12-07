import {
	type ConditionValue,
	createAuthorizer,
	definePolicy,
	type PolicyError,
	type PolicyErrorCode,
	type PolicyLiteral,
	type ResourceDefinition,
	trustedResource,
} from "../src/index.js";
import type { RolebookEnv } from "../src/middleware/hono.js";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read", "update"] },
		document: { parent: "workspace", actions: ["read"] },
	},
	roles: {
		viewer: { scope: "workspace", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});

const authorization = createAuthorizer(policy).bind({
	subject: { type: "user", id: "user_1" },
	assignments: [
		{
			subject: { type: "user", id: "user_1" },
			role: "viewer",
			scope: { resource: { type: "workspace", id: "workspace_1" }, appliesTo: "descendants" },
		},
	],
});

createAuthorizer(policy).bind({
	subject: { type: "user", id: "user_1" },
	assignments: [
		{
			subject: { type: "user", id: "user_1" },
			// @ts-expect-error assignments must name a role declared by this policy
			role: "ghost",
			scope: {
				resource: { type: "workspace", id: "workspace_1" },
				appliesTo: "descendants",
			},
		},
	],
});

authorization.check({
	permission: "document:read",
	resource: trustedResource({ type: "document", id: "document_1" }, [
		{ type: "workspace", id: "workspace_1" },
	]),
});

declare const contextAuthorization: RolebookEnv<typeof policy>["Variables"]["authorization"];
contextAuthorization.check({
	permission: "document:read",
	resource: trustedResource({ type: "document", id: "document_1" }, [
		{ type: "workspace", id: "workspace_1" },
	]),
});
contextAuthorization.check({
	// @ts-expect-error Hono context authorization preserves the policy's permission union
	permission: "document:delete",
	resource: trustedResource({ type: "document", id: "document_1" }, [
		{ type: "workspace", id: "workspace_1" },
	]),
});

// @ts-expect-error this repo enables exact optional properties; a looser consumer's explicit undefined field reads as omitted at runtime
authorization.check({
	permission: "document:read",
	resource: trustedResource({ type: "document", id: "document_1" }, [
		{ type: "workspace", id: "workspace_1" },
	]),
	field: undefined,
});

authorization.check({
	// @ts-expect-error requests cannot use policy wildcards
	permission: "document:*",
	resource: trustedResource({ type: "document", id: "x" }),
});
definePolicy({
	resources: { workspace: { actions: ["read"] } },
	roles: {
		invalid: {
			// @ts-expect-error role scope must name a declared resource type
			scope: "missing",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
	},
});

definePolicy({
	resources: { workspace: { actions: ["read"] } },
	roles: {
		viewer: {
			scope: "workspace",
			rules: [
				{
					effect: "allow",
					permission: "workspace:read",
					// @ts-expect-error fact paths must use a declared fact namespace
					where: {
						fact: "actor.id",
						operator: "equals",
						value: "user_1",
					},
				},
			],
		},
	},
});
const literalOperands: readonly ConditionValue[] = [
	{ fact: "subject.id" },
	{ label: "x", nested: { facts: ["subject.id"], factual: true } },
	[{ kind: "a" }, null, 1, "b"],
	{} as Readonly<Record<string, PolicyLiteral>>,
];
void literalOperands;
// @ts-expect-error a mistyped fact prefix is not a literal object
const mistypedFact: ConditionValue = { fact: "subjct.id" };
// @ts-expect-error fact references are never resolved inside an array literal
const nestedFact: ConditionValue = ["user_1", { fact: "subject.id" }];
// @ts-expect-error a fact reference has no other keys
const extraKey: ConditionValue = { fact: "subject.id", extra: true };
void [mistypedFact, nestedFact, extraKey];
definePolicy({
	resources: { workspace: { actions: ["read"] } },
	roles: {
		viewer: {
			scope: "workspace",
			rules: [
				{
					effect: "deny",
					permission: "workspace:read",
					// @ts-expect-error a mistyped fact reference is rejected inside definePolicy too
					where: {
						fact: "resource.ownerId",
						operator: "equals",
						value: { fact: "subjct.id" },
					},
				},
			],
		},
	},
});

const policyErrorCode = (error: PolicyError): PolicyErrorCode => error.code;
void policyErrorCode;

const resourceDefinition: ResourceDefinition<"read", "document"> = {
	// @ts-expect-error resource parent must be one of its declared keys
	parent: "missing",
	actions: ["read"],
};
void resourceDefinition;

const wildcardRawPolicy = {
	resources: {
		document: { actions: ["read", "update"] as const },
	},
	roles: {
		admin: {
			scope: "document",
			rules: [{ effect: "allow" as const, permission: "document:*" as const }],
		},
	},
};
const wildcardAuthorization = createAuthorizer(wildcardRawPolicy).bind({
	subject: { type: "user", id: "user_1" },
	assignments: [],
});
wildcardAuthorization.check({
	permission: "document:read",
	resource: trustedResource({ type: "document", id: "document_1" }),
});
declare const wildcardContextAuthorization: RolebookEnv<
	typeof wildcardRawPolicy
>["Variables"]["authorization"];
wildcardContextAuthorization.check({
	permission: "document:update",
	resource: trustedResource({ type: "document", id: "document_1" }),
});
