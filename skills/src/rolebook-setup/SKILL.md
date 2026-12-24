---
name: rolebook-setup
description: "Adds Rolebook authorization to a Next.js or Hono app in TypeScript: a policy file, a session-to-binding loader, trusted resource loaders, and server-side permission checks on routes. Use when the user asks to add Rolebook, add roles or permissions, protect routes or server actions, or check who may read or change a record."
license: Apache-2.0
compatibility: "TypeScript apps on Next.js or Hono (Node 24+ or Bun 1.4+)."
---

# Set up Rolebook

Add Rolebook to a Next.js or Hono app: a policy file, a session-to-binding loader, trusted resource loaders, and a server-side check on every protected route.

<!-- rolebook:requirements -->

## Find the framework

1. Read the app's `package.json`.
2. If it depends on `next`, follow `references/nextjs.md`.
3. If it depends on `hono`, follow `references/hono.md`.
4. If it depends on both, ask which server code to protect.
5. If it depends on neither, or there is no `tsconfig.json`, stop. Say that this skill supports TypeScript apps on Next.js or Hono.
6. For Hono, the installed `hono` version must satisfy `>=4.12.34 <5 || >=5.0.3 <6` (Rolebook's peer range). Hono 5 also needs `@rolebook/core` 1.3.0 or later. If either does not hold, stop as in Before you start step 2.

## Agree the model with the user

1. Read the schema and the models.
2. Propose the tenant resource type.
3. Propose each protected resource type and its single parent type.
4. Propose each type's concrete actions.
5. Propose the roles and each role's scope.
6. Get a yes for that proposal.
7. Write nothing before the yes.

## Write the policy

1. Write one file, `src/authz/policy.ts`. If the app has no `src/` directory, write `lib/authz/policy.ts`.
2. Export one `definePolicy()` result as `policy`, with a `version` string.
3. Use names made of lowercase letters, digits, and underscores.
4. Make every action concrete. A rule may use `type:*`. A check never does.
5. Do not add a bypass role.
6. Start from the policy below and rename it to the model the user accepted.
7. For tests, follow the `rolebook-write-roles` skill.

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

## Load assignments

<!-- rolebook:requires better-auth -->

If Better Auth supplies organization roles, use `createBetterAuthCoreBinding` from `@rolebook/better-auth/core` with the existing server `auth` and an explicit `roleMap`. This works with the existing database adapter, including Drizzle and Prisma. Keep the organization plugin and server-side sessions. Confirm the role mapping, call the returned loader with the request, return 401 for an undefined binding and pass a successful result to `authorizer.bind`. Continue at Load trusted resources.

Check workspace access before fetching a row by workspace and id. Test a removed member and a valid member requesting a different tenant's record. A decision covers the loaded snapshot. Recheck mutable facts in the write transaction when the write depends on them. See the [Better Auth guide](https://rolebook.dev/docs/better-auth).

<!-- /rolebook:requires -->

1. If the app stores role assignments, map the rows with `references/assignments.md`.
2. If roles come from the sign-in provider's organization roles, map them to workspace-scoped assignments only after the user confirms the mapping.
3. If that provider stores several roles in one comma-separated string, split the string. Never match a role by equality or by substring.
4. If there is no source of roles, stop and ask where roles should be stored.

## Load trusted resources

Write one loader per protected type. Follow `references/resources.md`.

## Protect the routes

1. Follow the framework reference.
2. Every route, server action, or handler that touches a protected record checks before it reads or writes.
3. No session answers 401.
4. A missing record and a denied record answer the same 404.

## Authorize list endpoints

For lists over application-owned tables, check database support in the [authorized lists guide](https://rolebook.dev/docs/authorized-lists). The optional query executor needs Core 1.1.0 or later in the 1.x line. Keep the mapping, authority loader and cursor key on the server. Derive the tenant and actor from the verified session on every page.

Start with checked mode. Follow the continuation even when a page is empty and incomplete. Use database mode only when the policy and schema meet its proof requirements. Only expose fields approved for filtering, ordering, search and display.

Compare keys, order and totals against independent point checks with the [query testkit](https://rolebook.dev/docs/query-testkit). Include a revoked grant, a denied row and the same resource ID in two tenants. Test malformed data separately from budget exhaustion.

## Test it

1. Add the policy table test from `rolebook-write-roles`.
2. Add one route test per protected route: no session answers 401, no role answers 404, and the role answers 2xx.
3. Run the type check and the tests.

## Check your work

1. Every protected route, server action, and handler has a check.
2. `subject.id` and the tenant come only from the session.
3. Every resource is loaded by tenant id and id.
4. No row is spread into an assignment, a binding, or a resource.
5. A Hono app calls `app.onError()`.
6. Denied and missing answer the same response.
7. No client code decides access.
8. There is no bypass role and no request wildcard.
