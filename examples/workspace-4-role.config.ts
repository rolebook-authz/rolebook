import { definePolicy } from "@rolebook/core";

export default definePolicy({
	resources: { workspace: { actions: ["read", "update", "delete"] } },
	roles: {
		member: { scope: "workspace", rules: [{ effect: "allow", permission: "workspace:read" }] },
		admin: {
			scope: "workspace",
			inherits: ["member"],
			rules: [{ effect: "allow", permission: "workspace:*" }],
		},
	},
});
