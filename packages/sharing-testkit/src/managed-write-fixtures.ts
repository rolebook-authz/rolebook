import { definePolicy } from "@rolebook/core";

/** 66-derived decisions shared by managed PostgreSQL and SQLite acceptance suites. */
export const managedWritePolicy = definePolicy({
	resources: { document: { actions: ["update"] } },
	version: "managed-write-fixture-v1",
	roles: {
		editor: { scope: "document", rules: [{ effect: "allow", permission: "document:update" }] },
		blocked: { scope: "document", rules: [{ effect: "deny", permission: "document:update" }] },
		title_editor: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:update", fields: ["title"] }],
		},
		title_blocked: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:update", fields: ["title"] }],
		},
		private_editor: {
			scope: "document",
			rules: [
				{
					effect: "allow",
					permission: "document:update",
					where: { fact: "resource.visibility", operator: "equals", value: "private" },
				},
			],
		},
	},
});

export const managedWriteDecisionFixtures = Object.freeze([
	{
		id: "MW-FIELD-ALLOW",
		roles: ["title_editor"],
		before: { title: "before", visibility: "private" },
		patch: { title: "after" },
		allowed: true,
	},
	{
		id: "MW-FIELD-DENY",
		roles: ["editor", "title_blocked"],
		before: { title: "before", visibility: "private" },
		patch: { title: "after" },
		allowed: false,
	},
	{
		id: "MW-MIXED-PATCH",
		roles: ["title_editor"],
		before: { title: "before", visibility: "private" },
		patch: { title: "after", visibility: "public" },
		allowed: false,
	},
	{
		id: "MW-POST-STATE-DENY",
		roles: ["private_editor"],
		before: { title: "before", visibility: "private" },
		patch: { visibility: "public" },
		allowed: false,
	},
	{
		id: "MW-PRE-STATE-DENY",
		roles: ["private_editor"],
		before: { title: "before", visibility: "public" },
		patch: { visibility: "private" },
		allowed: false,
	},
	{
		id: "MW-STABLE-STATE-ALLOW",
		roles: ["private_editor"],
		before: { title: "before", visibility: "private" },
		patch: { title: "after" },
		allowed: true,
	},
	{
		id: "MW-NOOP-DENY",
		roles: ["editor", "title_blocked"],
		before: { title: "before", visibility: "private" },
		patch: { title: "before" },
		allowed: false,
	},
	{
		id: "MW-UNDECLARED-DENY-IRRELEVANT",
		roles: ["editor", "title_blocked"],
		before: { title: "before", visibility: "private" },
		patch: { visibility: "public" },
		allowed: true,
	},
	{
		id: "MW-RESOURCE-DENY-WINS",
		roles: ["title_editor", "blocked"],
		before: { title: "before", visibility: "private" },
		patch: { title: "after" },
		allowed: false,
	},
] as const);
