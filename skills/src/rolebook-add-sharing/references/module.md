# Create the sharing module

Call `createProjectSharing` once at startup. Pass the storage adapter and the identity adapter from their references. Read `SHARING_INVITATION_KEY` and `SHARING_LISTING_CURSOR_KEY` as `references/keys.md` describes. An empty key throws here, so the app fails to start instead of running unsafely.

```ts file=authz/sharing.ts
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { policy } from "./policy";

// Called once at startup with the storage adapter and identity adapter from the references.
// An empty or hand-typed key throws here: the app fails to start instead of running unsafely.
export function createProjectSharing(projectAdapter: SharingAdapter, identity: TenantIdentityAdapter) {
	return createSharing({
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
	});
}
```
