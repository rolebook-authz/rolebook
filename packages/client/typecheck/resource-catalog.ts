import type { SharingResourceConfiguration } from "@rolebook/sharing";

/**
 * The only list of resource names, roles, and actions. The server definition and the browser
 * client both read this object. It has no adapter, so importing it does not pull a database.
 */
export const catalog = {
	document: {
		memberRoles: { editor: "document_editor", viewer: "document_viewer" },
		ownershipRole: "document_owner",
		actions: { read: "document:read", comment: "document:comment" },
		management: {
			members: "document:share",
			invitations: "document:share",
			ownership: "document:share",
		},
	},
	folder: {
		memberRoles: { manager: "folder_manager" },
		ownershipRole: "folder_owner",
		actions: { list: "folder:list" },
		management: {
			members: "folder:share",
			invitations: "folder:share",
			ownership: "folder:share",
		},
	},
} as const satisfies Readonly<Record<string, Omit<SharingResourceConfiguration, "adapter">>>;

export type AppResources = {
	readonly [K in keyof typeof catalog]: (typeof catalog)[K] &
		Pick<SharingResourceConfiguration, "adapter">;
};
