# Extend the policy

Repeat the policy file from setup, then add the sharing actions on the resource type. Show the user the diff. Write it only after a yes.

```ts file=authz/policy.ts
import { definePolicy } from "@rolebook/core";

export const policy = definePolicy({
	version: "1.0.0",
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		workspace_member: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
```
