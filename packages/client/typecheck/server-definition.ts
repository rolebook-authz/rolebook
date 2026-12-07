import { definePolicy } from "@rolebook/core";
import { createMemorySharingAdapter, defineSharing } from "@rolebook/sharing";
import { type AppResources, catalog } from "./resource-catalog";

const adapter = createMemorySharingAdapter();

export const definition = defineSharing({
	policy: definePolicy({
		version: "recipe",
		resources: {
			document: { actions: ["read", "comment", "share"] },
			folder: { actions: ["list", "share"] },
		},
		roles: {
			document_owner: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:*" }],
			},
			document_editor: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:comment" }],
			},
			document_viewer: {
				scope: "document",
				rules: [{ effect: "allow", permission: "document:read" }],
			},
			folder_owner: {
				scope: "folder",
				rules: [{ effect: "allow", permission: "folder:*" }],
			},
			folder_manager: {
				scope: "folder",
				rules: [{ effect: "allow", permission: "folder:list" }],
			},
		},
	}),
	resources: {
		document: { ...catalog.document, adapter },
		folder: { ...catalog.folder, adapter },
	},
});

type ServerResources = typeof definition.resources;
type ServerMatchesCatalog = ServerResources extends AppResources ? true : false;
export const serverMatchesCatalog: ServerMatchesCatalog = true;
