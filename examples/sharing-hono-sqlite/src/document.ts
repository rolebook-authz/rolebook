import type { BetterAuthSharingResources } from "@rolebook/better-auth";
/**
 * The one resource type: a document, owned by one user, inside one organization (the tenant).
 * Defined on the server only; browser code takes its types from here with `import type`.
 */
import { definePolicy, trustedResource } from "@rolebook/core";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";

export const policy = definePolicy({
	version: "1.0.0",
	resources: {
		organization: { actions: ["read"] },
		document: {
			parent: "organization",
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
		document_owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		document_editor: {
			scope: "document",
			rules: [
				{ effect: "allow", permission: "document:read" },
				{ effect: "allow", permission: "document:update" },
			],
		},
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

/**
 * Sharing for `document`: the owner role comes from ownership; editor and viewer are the roles an
 * owner may grant. Organization membership grants none of them: it only makes a user eligible to
 * be granted one.
 */
export const resources = {
	document: {
		ownershipRole: "document_owner",
		memberRoles: { editor: "document_editor", viewer: "document_viewer" },
		actions: {
			read: "document:read",
			update: "document:update",
			delete: "document:delete",
			manage_members: "document:manage_members",
			manage_invitations: "document:manage_invitations",
			transfer_ownership: "document:transfer_ownership",
		},
		management: {
			members: "document:manage_members",
			invitations: "document:manage_invitations",
			ownership: "document:transfer_ownership",
		},
	},
} as const satisfies BetterAuthSharingResources;

export type ExampleResources = typeof resources;
export type DocumentRole = keyof ExampleResources["document"]["memberRoles"];
export type DocumentAction = keyof ExampleResources["document"]["actions"];

/**
 * What a caller must be allowed to do to open a document over `GET /api/documents/:id`. The README's
 * first change is to this line.
 */
export const OPEN_DOCUMENT_ACTION: DocumentAction = "read";

/** Explicit SQLite descriptor: which table, tenant column, id and version the adapter reads. */
export const documentDescriptor: SqliteResourceDescriptor = {
	resourceType: "document",
	table: "document",
	tenantColumn: "organization_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceColumns: [],
	resourceFromRow: (row) =>
		trustedResource(
			{ type: "document", id: String(row.id) },
			[{ type: "organization", id: String(row.organization_id) }],
			{},
		),
};
