import { definePolicy } from "@rolebook/core";

export const policy = definePolicy({
	version: "4.0.0",
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read", "update"] },
		project: { parent: "workspace", actions: ["read", "update"] },
	},
	roles: {
		workspace_editor: {
			scope: "workspace",
			rules: [
				{ effect: "allow", permission: "workspace:update" },
				{ effect: "allow", permission: "project:update" },
			],
		},
	},
});
