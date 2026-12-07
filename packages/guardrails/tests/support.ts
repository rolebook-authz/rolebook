import { createAuthorizer, definePolicy, type ResourceRef, trustedResource } from "@rolebook/core";
import { noteLoaded } from "../src/grant-clock.js";
import type { GuardrailPolicy, GuardrailSet } from "../src/index.js";

export const policy = definePolicy({
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		environment: { parent: "organization", actions: ["read", "deploy"] },
		service: { parent: "environment", actions: ["read", "deploy", "delete"] },
	},
	roles: {
		deployer: {
			scope: "organization",
			rules: [
				{ effect: "allow", permission: "service:*" },
				{ effect: "allow", permission: "environment:*" },
			],
		},
		reader: { scope: "organization", rules: [{ effect: "allow", permission: "service:read" }] },
	},
});

export const authorizer = createAuthorizer(policy);
export const org: ResourceRef = { type: "organization", id: "org_1" };
export const platform: ResourceRef = { type: "team", id: "platform" };
export const alice: ResourceRef = { type: "user", id: "alice" };
export const bob: ResourceRef = { type: "user", id: "bob" };
export const carol: ResourceRef = { type: "user", id: "carol" };

export function service(env: string, id = "billing-api", attributes: Record<string, unknown> = {}) {
	return trustedResource(
		{ type: "service", id },
		[{ type: "environment", id: env }, org],
		attributes,
	);
}

export function assignment(subject: ResourceRef, role: "deployer" | "reader" = "deployer") {
	return {
		subject,
		role,
		scope: { resource: org, appliesTo: "descendants" as const },
	};
}

export const prodDeploys: GuardrailPolicy = {
	id: "prod-deploys",
	name: "Production deploys need approval",
	status: "enforced",
	revision: 7,
	when: [
		{ field: "principal", operator: "isAnyOf", values: ["team:platform"] },
		{ field: "permission", operator: "matches", values: ["service:deploy", "environment:*"] },
		{ field: "scope.environment", operator: "isAnyOf", values: ["production"] },
	],
	effect: {
		type: "requireApproval",
		approvers: [{ type: "team", id: "security-oncall" }, bob],
		requestTtlSeconds: 900,
		grantTtlSeconds: 900,
	},
	except: [
		{
			id: "sev1",
			label: "During a SEV1 incident",
			enabled: true,
			when: [{ field: "context.incident", operator: "isAnyOf", values: ["sev1"] }],
			notify: "#incidents",
		},
	],
};

export function set(...policies: GuardrailPolicy[]): GuardrailSet {
	return { format: "rolebook.guardrails/1", policies };
}

/** A grant as `grantsFor()` would hand it over in this process: noted as loaded at its `readAt`. */
export function loadedGrant<T extends { readonly readAt: string }>(grant: T): T {
	noteLoaded(grant, Date.parse(grant.readAt));
	return grant;
}
