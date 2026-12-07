# Permission-aware buttons

Return only the `allowed` record. The page uses it to show or disable controls. The server still checks the action.

```ts file=authz/buttons-route.ts
import { sharing } from "./sharing-module";

export async function projectButtons(request: Request, projectId: string) {
	const session = await getSession(request);
	if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const result = await sharing
		.forTenant({ tenantId: session.tenantId, actor: { type: "user", id: session.userId } })
		.permissions({ resource: { type: "project", id: projectId } });
	if (!result.ok) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ allowed: result.permissions.allowed });
}
```
