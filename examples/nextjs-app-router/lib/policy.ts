/** The rules. A document belongs to one organization, which is the tenant. */
import { createAuthorizer, definePolicy } from "@rolebook/core";

const policy = definePolicy({
	version: "1.0.0",
	resources: {
		organization: { actions: ["read"] },
		document: { parent: "organization", actions: ["read"] },
	},
	roles: {
		viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

export type Role = keyof typeof policy.roles;

export const authorizer = createAuthorizer(policy);
