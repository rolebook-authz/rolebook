# Share dialog data

`invitations` is absent for a members-only manager. Groups appear with their own subject type and are labelled, not expanded. Do not use `sharingRevision` as a cache key.

```ts file=authz/access-route.ts
import { sharing } from "./sharing-module";

export async function projectAccess(request: Request, projectId: string) {
	const session = await getSession(request);
	if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const result = await sharing
		.forTenant({ tenantId: session.tenantId, actor: { type: "user", id: session.userId } })
		.describeAccess({ resource: { type: "project", id: projectId } });
	if (!result.ok) return Response.json({ error: "Not found" }, { status: 404 });
	const { owner, members, invitations, sharingRevision } = result.access;
	return Response.json({
		sharingRevision,
		owner: owner.subject,
		members: members.map((member) => ({
			subject: member.subject,
			role: member.role,
			expiresAt: member.expiresAt?.toISOString() ?? null,
		})),
		invitations:
			invitations?.map((invitation) => ({
				id: invitation.id,
				recipient: invitation.recipient,
				role: invitation.role,
				expiresAt: invitation.expiresAt.toISOString(),
			})) ?? null,
	});
}
```
