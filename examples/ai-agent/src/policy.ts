/** The rules: what a role may do, and which of those actions a second person must approve. */
import { createAuthorizer, definePolicy } from "@rolebook/core";
import { createGuardrails, GUARDRAILS_FORMAT } from "@rolebook/guardrails";

const policy = definePolicy({
	version: "1.0.0",
	resources: {
		document: { actions: ["read", "rename"] },
	},
	roles: {
		editor: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:rename" },
			],
		},
	},
});

export const authorizer = createAuthorizer(policy);

/** How long an approval lets the same call run again. */
export const GRANT_SECONDS = 300;

export const guardrails = createGuardrails({
	format: GUARDRAILS_FORMAT,
	policies: [
		{
			id: "review-renames",
			name: "Ari reviews every rename",
			status: "enforced",
			// Every condition must match.
			when: [{ field: "permission", operator: "isAnyOf", values: ["document:rename"] }],
			effect: {
				type: "requireApproval",
				approvers: [{ type: "user", id: "ari" }],
				requestTtlSeconds: 600,
				grantTtlSeconds: GRANT_SECONDS,
			},
		},
	],
});
