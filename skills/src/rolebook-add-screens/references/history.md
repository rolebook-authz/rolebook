# Access history

Return events newest first. An event never includes `idempotencyKey`. A cursor dies with its event: on 400, restart from the first page. A deleted resource's history is not reachable from this route.

```ts file=authz/history-route.ts
import { AuditHistoryError, InvalidCursorError } from "@rolebook/sharing";
import { sharing } from "./sharing-module";

export async function projectHistory(request: Request, projectId: string, cursor: string | undefined) {
	const session = await getSession(request);
	if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const result = await sharing
			.forTenant({ tenantId: session.tenantId, actor: { type: "user", id: session.userId } })
			.auditHistory({
				resource: { type: "project", id: projectId },
				limit: 50,
				...(cursor === undefined ? {} : { cursor }),
			});
		if (!result.ok) return Response.json({ error: "Not found" }, { status: 404 });
		return Response.json({
			events: result.page.events.map((event) => ({
				id: event.id,
				action: event.action,
				actor: event.actor,
				subject: event.subject ?? null,
				occurredAt: event.occurredAt.toISOString(),
			})),
			nextCursor: result.page.nextCursor ?? null,
			exhausted: result.page.exhausted,
		});
	} catch (error) {
		if (error instanceof InvalidCursorError || error instanceof AuditHistoryError) {
			return Response.json({ error: error.code }, { status: 400 });
		}
		throw error;
	}
}
```
