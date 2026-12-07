// Prelude for sharing snippets (prelude=sharing): the project-sharing policy and definition used across
// the sharing pages, a sharing instance, and a tenant facade for user_123 in workspace ws_456. The
// storage and identity adapters are declared: the application builds them (see the adapter pages).
const __rolebook = await import("@rolebook/core");
const __sharing = await import("@rolebook/sharing");

const policy = __rolebook.definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: {
			parent: "workspace",
			actions: [
				"read",
				"update",
				"delete",
				"manage_members",
				"manage_invitations",
				"transfer_ownership",
			],
		},
	},
	roles: {
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:*" }],
		},
		project_manager: {
			scope: "project",
			inherits: ["project_editor"],
			rules: [
				{ effect: "allow", permission: "project:manage_members" },
				{ effect: "allow", permission: "project:manage_invitations" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
});

declare const projectAdapter: import("@rolebook/sharing").SharingAdapter;
declare const identity: import("@rolebook/sharing").TenantIdentityAdapter;

const definition = __sharing.defineSharing({
	policy,
	resources: {
		project: {
			memberRoles: {
				viewer: "project_viewer",
				editor: "project_editor",
				manager: "project_manager",
			},
			ownershipRole: "project_owner",
			actions: { read: "project:read", update: "project:update", delete: "project:delete" },
			management: {
				members: "project:manage_members",
				invitations: "project:manage_invitations",
				ownership: "project:transfer_ownership",
			},
			adapter: projectAdapter,
		},
	},
});

const invitationTokens = __sharing.createHmacInvitationTokens(
	__sharing.generateInvitationTokenKey(),
);

const sharing = __sharing.createSharing({ definition, identity, invitationTokens });

const tenantId = "ws_456";
const actor = { type: "user", id: "user_123" } as const;
const tenant = sharing.forTenant({ tenantId, actor });
const projectId = "project_1";
