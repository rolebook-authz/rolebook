# The app's sharing module

This stands for the app's module that calls `createProjectSharing` once and exports `sharing`. Import that real module; never copy this declaration into the app.

```ts file=authz/sharing-module.ts
import type { ResourceSharing, SharingAdapter } from "@rolebook/sharing";

// Stands for the module rolebook-add-sharing wrote. In the app, import that module instead.
interface ProjectSharing {
	readonly memberRoles: { readonly editor: "project_editor"; readonly viewer: "project_viewer" };
	readonly ownershipRole: "project_owner";
	readonly actions: { readonly read: "project:read"; readonly update: "project:update" };
	readonly management: {
		readonly members: "project:manage_members";
		readonly invitations: "project:manage_invitations";
		readonly ownership: "project:transfer_ownership";
	};
	readonly adapter: SharingAdapter;
}
export declare const sharing: ResourceSharing<{ readonly project: ProjectSharing }>;
```
