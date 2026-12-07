# Test the policy

Repeat the policy module, then the table test. Run it with `bun test`. With Vitest or Jest, change only the import line.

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

```ts file=authz/policy.test.ts
import { describe, expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { policy } from "./policy";

const project = trustedResource({ type: "project", id: "p1" }, [{ type: "workspace", id: "w1" }]);
const authorizer = createAuthorizer(policy);

function as(role: "project_editor" | "project_viewer") {
	return authorizer.bind({
		subject: { type: "user", id: "u1" },
		assignments: [
			{
				subject: { type: "user", id: "u1" },
				role,
				scope: { resource: { type: "project", id: "p1" }, appliesTo: "self" },
			},
		],
	});
}

describe("project roles", () => {
	test.each([
		["project_editor", "project:update", true],
		["project_viewer", "project:update", false],
		["project_viewer", "project:read", true],
	] as const)("%s %s -> %p", (role, permission, allowed) => {
		expect(as(role).check({ permission, resource: project }).allowed).toBe(allowed);
	});
	test("no assignment, no access", () => {
		const decision = authorizer
			.bind({ subject: { type: "user", id: "u2" }, assignments: [] })
			.check({ permission: "project:read", resource: project });
		expect(decision.code).toBe("NOT_GRANTED");
	});
});
```
