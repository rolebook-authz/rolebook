import { definePolicy } from "@rolebook/core";

export default definePolicy({
	resources: { workspace: { actions: ["read", "update"] } },
	roles: {
		viewer: { scope: "workspace", rules: [{ effect: "allow", permission: "workspace:read" }] },
		editor: {
			scope: "workspace",
			inherits: ["viewer"],
			rules: [{ effect: "allow", permission: "workspace:update" }],
		},
	},
});
