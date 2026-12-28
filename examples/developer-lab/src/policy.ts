// The one policy behind every tool in the lab. The graph, the checks and the tool guards all read it.
import { createAuthorizer, definePolicy } from "@rolebook/core";

export const policy = definePolicy({
	resources: { document: { actions: ["read", "rename", "archive"] } },
	roles: {
		viewer: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "deny", permission: "document:read", fields: ["budget"] },
			],
		},
		editor: {
			scope: "document",
			inherits: ["viewer"],
			rules: [{ effect: "allow", permission: "document:rename" }],
		},
		owner: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:rename" },
				{ effect: "allow", permission: "document:archive" },
			],
		},
	},
});

export const authorizer = createAuthorizer(policy);

export type RoleId = keyof typeof policy.roles;
export const roleIds = Object.keys(policy.roles) as RoleId[];

/** Every field of a document. A read is checked field by field. */
export const documentFields = ["title", "status", "budget"] as const;
export type DocumentField = (typeof documentFields)[number];

type Action = (typeof policy.resources.document.actions)[number];
export interface Check {
	readonly id: string;
	readonly label: string;
	readonly permission: `document:${Action}`;
	readonly field?: DocumentField;
}

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** Every question the lab asks: one for each readable field, and one for each other action. */
export const checks: readonly Check[] = policy.resources.document.actions.flatMap(
	(action): Check[] =>
		action === "read"
			? documentFields.map((field) => ({
					id: `read-${field}`,
					label: `Read ${field}`,
					permission: `document:${action}`,
					field,
				}))
			: [{ id: action, label: capitalize(action), permission: `document:${action}` }],
);

export function checkById(id: string): Check {
	const found = checks.find((check) => check.id === id);
	if (!found) throw new Error(`Unknown check ${id}`);
	return found;
}
