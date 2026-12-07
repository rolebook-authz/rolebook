# Protect a Next.js route

Check in route handlers, server actions, and server-side data loading. Next.js middleware alone is not enforcement. Client components never decide access. A server action repeats the check at its top. Create the authorizer once at module scope with `createAuthorizer()`.

```ts file=authz/next-route.ts
import { createAuthorizer } from "@rolebook/core";
import { loadAssignments } from "./assignments";
import { policy } from "./policy";
import { loadTrustedProject } from "./resource";

const authorizer = createAuthorizer(policy);

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const session = await getSession(request);
	if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const resource = await loadTrustedProject(session.tenantId, id);
	if (!resource) return Response.json({ error: "Not found" }, { status: 404 });
	const decision = authorizer
		.bind({
			subject: { type: "user", id: session.userId },
			assignments: await loadAssignments(session.tenantId, session.userId),
		})
		.check({ permission: "project:read", resource });
	if (!decision.allowed) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ id });
}
```
