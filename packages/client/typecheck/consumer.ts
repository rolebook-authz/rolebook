import { createSharingClient } from "@rolebook/client";
import type { AppResources } from "./resource-catalog";

const resources = createSharingClient<AppResources>({ baseUrl: "/api/sharing" });
const unparameterized = createSharingClient({ baseUrl: "/api/sharing" });

const subject = { type: "user", id: "user-1" } as const;

const decision = await resources.authorize({
	resource: { type: "document", id: "document-1" },
	action: "read",
});
await resources.permissions({ resource: { type: "document", id: "document-1" } });
const described = await resources.describeAccess({
	resource: { type: "document", id: "document-1" },
});
await resources.listAccessible({ type: "folder", action: "list", limit: 20 });
await resources.auditHistory({ resource: { type: "folder", id: "folder-1" }, limit: 20 });
const mutation = await resources.execute({
	kind: "grantRole",
	resource: { type: "document", id: "document-1" },
	subject,
	role: "editor",
	idempotencyKey: "grant-document",
});

type DocumentRole = keyof AppResources["document"]["memberRoles"];
if (described.ok) {
	const member = described.access.members[0];
	if (member) {
		const role: DocumentRole = member.role;
		void role;
	}
}

await unparameterized.authorize({
	resource: { type: "project", id: "project-1" },
	action: "read",
});

void decision;
void mutation;

// @ts-expect-error folder is not a document resource, and list is not a document action
await resources.authorize({ resource: { type: "document", id: "document-1" }, action: "list" });

// @ts-expect-error project is not in the catalog
await resources.authorize({ resource: { type: "project", id: "project-1" }, action: "read" });

await resources.execute({
	kind: "grantRole",
	resource: { type: "folder", id: "folder-1" },
	subject,
	// @ts-expect-error editor is a document role, not a folder role
	role: "editor",
	idempotencyKey: "wrong-role",
});

// @ts-expect-error a mutation result has no authorization decision
void mutation.decision;

await resources.permissions({
	// @ts-expect-error project is not a catalog resource
	resource: { type: "project", id: "project-1" },
});
await resources.describeAccess({
	// @ts-expect-error project is not a catalog resource
	resource: { type: "project", id: "project-1" },
});
await resources.listAccessible({
	type: "document",
	// @ts-expect-error list is a folder action
	action: "list",
	limit: 20,
});
await resources.auditHistory({
	// @ts-expect-error project is not a catalog resource
	resource: { type: "project", id: "project-1" },
	limit: 20,
});

const inspected = await resources.explain({
	resource: { type: "document", id: "document-1" },
	action: "comment",
	subject,
	field: "title",
});
if (inspected.ok) {
	const digest: string = inspected.explanation.policyDigest;
	void digest;
} else {
	const code:
		| "INVALID_REQUEST"
		| "NOT_FOUND_OR_DENIED"
		| "RATE_LIMITED"
		| "INSPECTION_UNAVAILABLE" = inspected.code;
	void code;
}
await unparameterized.explain({ resource: { type: "project", id: "project-1" }, action: "read" });
// @ts-expect-error list is a folder action, not a document action
await resources.explain({ resource: { type: "document", id: "document-1" }, action: "list" });
await resources.explain({
	resource: { type: "document", id: "document-1" },
	action: "read",
	// @ts-expect-error tenant and actor come from the server session, never the body
	tenantId: "tenant-1",
});
