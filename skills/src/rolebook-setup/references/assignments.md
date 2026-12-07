# Load assignments

Map each stored row to a Rolebook assignment. Replace `loadAssignmentRows` with the app's query. That query filters by the tenant id and the session user id.

1. Set `subject` to `{ type: "user", id: userId }` from the function arguments, which came from the session.
2. Set `role` to the row's role. The cast is safe because Rolebook validates every role when it binds; an unknown role denies the binding.
3. Set `scope.resource` from the row's scope type and scope id.
4. Set `scope.appliesTo` from the row. Use `"self"` or `"descendants"` only.
5. Return exactly those fields. Never spread the row: an extra key denies the binding.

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
