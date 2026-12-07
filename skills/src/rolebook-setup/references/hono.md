# Protect a Hono route

`app.onError()` is required so a downstream `enforce()` denial becomes the forbidden response. `onForbidden` returns the same 404 as a missing resource. Leave `reuseBindingPerRequest` off unless `getBinding` reads only the session. `RolebookEnv<typeof policy>` keeps the permission union typed.

```ts file=authz/hono-app.ts
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createRolebookMiddleware, type RolebookEnv } from "@rolebook/core/middleware/hono";
import { loadAssignments } from "./assignments";
import { policy } from "./policy";
import { loadTrustedProject } from "./resource";

const app = new Hono<RolebookEnv<typeof policy>>();
const rolebook = createRolebookMiddleware({
	policy,
	getBinding: async (context) => {
		const session = await getSession(context.req.raw);
		if (!session) return undefined;
		return {
			subject: { type: "user", id: session.userId },
			assignments: await loadAssignments(session.tenantId, session.userId),
		};
	},
	onForbidden: (context) => context.json({ error: "Not found" }, 404),
});
app.onError(rolebook.onError);

app.get(
	"/projects/:id",
	rolebook.requirePermission(async (context) => {
		const session = await getSession(context.req.raw);
		if (!session) throw new HTTPException(401);
		const id = context.req.param("id");
		const resource = id ? await loadTrustedProject(session.tenantId, id) : undefined;
		if (!resource) throw new HTTPException(404, { res: Response.json({ error: "Not found" }, { status: 404 }) });
		return { permission: "project:read", resource };
	}),
	(context) => context.json({ ok: true }),
);
export default app;
```
