# Reproduce the check

Use the app's policy, assignment loader, and resource loader. Do not retype the facts.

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

```ts file=authz/assignments.ts
import type { RoleAssignment } from "@rolebook/core";
import type { policy } from "./policy";

export type AppRole = keyof typeof policy.roles & string;

// Map each row to exactly the documented fields. Never spread a row: an extra key denies the binding.
// The cast is safe because Rolebook validates every role at bind time; an unknown role denies.
export async function loadAssignments(tenantId: string, userId: string) {
	const rows = await loadAssignmentRows({ tenantId, userId });
	return rows.map(
		(row): RoleAssignment<AppRole> => ({
			subject: { type: "user", id: userId },
			role: row.role as AppRole,
			scope: { resource: { type: row.scope_type, id: row.scope_id }, appliesTo: row.applies_to },
		}),
	);
}
```

```ts file=authz/resource.ts
import { trustedResource } from "@rolebook/core";

export async function loadTrustedProject(tenantId: string, id: string) {
	const row = await loadProjectRow({ tenantId, id });
	if (!row || row.workspace_id !== tenantId) return undefined;
	return trustedResource(
		{ type: "project", id: row.id },
		[{ type: "workspace", id: row.workspace_id }],
		{ ownerId: row.owner_id, status: row.status },
	);
}
```

```ts file=authz/explain.ts
import { createAuthorizer } from "@rolebook/core";
import { loadAssignments } from "./assignments";
import { policy } from "./policy";
import { loadTrustedProject } from "./resource";

export async function explainProjectUpdate(tenantId: string, userId: string, projectId: string) {
	const resource = await loadTrustedProject(tenantId, projectId);
	if (!resource) return { found: false as const };
	const explanation = createAuthorizer(policy)
		.bind({
			subject: { type: "user", id: userId },
			assignments: await loadAssignments(tenantId, userId),
		})
		.explain({ permission: "project:update", resource });
	return {
		found: true as const,
		code: explanation.code,
		matched: explanation.matched,
		trace: explanation.trace,
		traceTruncated: explanation.traceTruncated,
	};
}
```
