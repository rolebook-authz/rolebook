# Switch the module to versioned sharing

`createVersionedSharing()` takes everything `createSharing()` took, plus `policyStore`. It loads the active policy from the store. With an empty store it saves and activates the code policy as generation `"1"`; after that the store wins, and `current()` reports whether the code policy still matches (`seedMatchesActive`). It refuses to start with `ADAPTER_NOT_FENCED` unless every adapter in the definition was built with `fencePolicy`.

Reads confirm the active version at most every `refreshIntervalMs` (5,000 by default, 100 to 60,000). While the store is unreachable they keep using the last confirmed version for up to `maxStalenessMs` (30,000 by default, at most 300,000), then fail with `PolicyUnavailableError`. Keep the defaults unless the user has a reason.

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

```ts file=authz/versioned-sharing.ts
import {
	createHmacInvitationTokens,
	createVersionedSharing,
	defineSharing,
	type PolicyStore,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { policy } from "./policy";

// Called once at startup and awaited. The policy here is only the seed for an empty store.
export function createVersionedProjectSharing(
	projectAdapter: SharingAdapter,
	identity: TenantIdentityAdapter,
	policyStore: PolicyStore,
) {
	return createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", update: "project:update" },
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter: projectAdapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(process.env.SHARING_INVITATION_KEY ?? ""),
		listingCursorKey: process.env.SHARING_LISTING_CURSOR_KEY ?? "",
		policyStore,
		// Fires once when the stored policy no longer matches the code policy: publish or revert it.
		onSeedDrift: ({ seedDigest, activeDigest, generation }) =>
			console.warn("rolebook policy differs from the code policy", {
				seedDigest,
				activeDigest,
				generation,
			}),
	});
}
```

The app's module awaits it once and exports the result as `sharing`, so the existing routes keep working:

```ts file=authz/versioned-sharing-module.ts
import type { createVersionedProjectSharing } from "./versioned-sharing";

// Stands for the app module that awaits createVersionedProjectSharing once at startup and exports
// the result. In the app, import that module instead.
export declare const sharing: Awaited<ReturnType<typeof createVersionedProjectSharing>>;
```

A read answers 503 when the policy cannot be used. Never treat the error as an allow:

```ts file=authz/read-route.ts
import { PolicyUnavailableError } from "@rolebook/sharing";
import { sharing } from "./versioned-sharing-module";

export async function readProject(request: Request, projectId: string) {
	const session = await getSession(request);
	if (!session) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const decision = await sharing
			.forTenant({ tenantId: session.tenantId, actor: { type: "user", id: session.userId } })
			.authorize({ resource: { type: "project", id: projectId }, action: "read" });
		if (!decision.allowed) return Response.json({ error: "Not found" }, { status: 404 });
	} catch (error) {
		if (error instanceof PolicyUnavailableError) {
			console.error("rolebook policy unavailable", { reason: error.reason });
			return Response.json({ error: "Unavailable" }, { status: 503 });
		}
		throw error;
	}
	const row = await loadProjectRow({ tenantId: session.tenantId, id: projectId });
	if (!row) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ id: row.id, title: row.title, status: row.status });
}
```

Some failures stick until every instance restarts: the stored pointer going backwards (`POINTER_REGRESSED`), changing digest at the same generation (`POINTER_DIGEST_MISMATCH`), or not decoding (`POINTER_INVALID`, `VERSION_INVALID`). Restoring an older generation or repairing the pointer needs a restart of every instance. A tenant whose custom-role rows do not decode fails with `TENANT_ROLES_INVALID` for that tenant only.
