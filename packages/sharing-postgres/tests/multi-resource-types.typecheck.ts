import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";

declare const projectAdapter: SharingAdapter;
declare const folderAdapter: SharingAdapter;
declare const identity: TenantIdentityAdapter;

const policy = definePolicy({
	resources: {
		project: { actions: ["view", "manage"] },
		folder: { actions: ["browse", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_editor: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:view" }],
		},
		folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
		folder_contributor: {
			scope: "folder",
			rules: [{ effect: "allow", permission: "folder:browse" }],
		},
	},
});

const sharing = createSharing({
	definition: defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { editor: "project_editor" },
				ownershipRole: "project_owner",
				actions: { view: "project:view" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
				adapter: projectAdapter,
			},
			folder: {
				memberRoles: { contributor: "folder_contributor" },
				ownershipRole: "folder_owner",
				actions: { browse: "folder:browse" },
				management: {
					members: "folder:manage",
					invitations: "folder:manage",
					ownership: "folder:manage",
				},
				adapter: folderAdapter,
			},
		},
	}),
	identity,
	invitationTokens: createHmacInvitationTokens(
		"rbk1_pYmZUE6m58EYNuBnN1GhoGXRZjnzSYqfd2m2qMgXH4swKws21",
	),
});

const tenant = sharing.forTenant({
	tenantId: "workspace-1",
	actor: { type: "user", id: "user-1" },
});

void tenant.authorize({ resource: { type: "project", id: "project-1" }, action: "view" });
void tenant.authorize({ resource: { type: "folder", id: "folder-1" }, action: "browse" });
void tenant.execute({
	kind: "grantRole",
	resource: { type: "project", id: "project-1" },
	subject: { type: "user", id: "user-2" },
	role: "editor",
	idempotencyKey: "project-grant",
});
void tenant.execute({
	kind: "grantRole",
	resource: { type: "folder", id: "folder-1" },
	subject: { type: "user", id: "user-2" },
	role: "contributor",
	idempotencyKey: "folder-grant",
});

void tenant.authorize<"project">({
	resource: { type: "project", id: "project-1" },
	// @ts-expect-error Folder actions are not valid project actions.
	action: "browse",
});
void tenant.execute({
	kind: "grantRole",
	resource: { type: "folder", id: "folder-1" },
	subject: { type: "user", id: "user-2" },
	// @ts-expect-error Project member roles are not valid folder member roles.
	role: "editor",
	idempotencyKey: "invalid-folder-grant",
});
