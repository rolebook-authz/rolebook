/**
 * The one resource type: a document inside one organization, which is the tenant. Its owner may
 * share it, and a viewer may read it. Organization membership and organization roles grant nothing:
 * they only make a user eligible to be given a role on a document.
 */
import { definePolicy, trustedResource } from "@rolebook/core";
import type { SqliteResourceDescriptor } from "@rolebook/sharing-sqlite";

/** Part of every browser cache key, so a policy change never shows an answer from the last one. */
export const POLICY_VERSION = "1.0.0";

export const policy = definePolicy({
	version: POLICY_VERSION,
	resources: {
		organization: { actions: ["read"] },
		document: {
			parent: "organization",
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		document_owner: { scope: "document", rules: [{ effect: "allow", permission: "document:*" }] },
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

export const documentConfiguration = {
	ownershipRole: "document_owner",
	memberRoles: { viewer: "document_viewer" },
	actions: { read: "document:read", manage_members: "document:manage_members" },
	management: {
		members: "document:manage_members",
		invitations: "document:manage_invitations",
		ownership: "document:transfer_ownership",
	},
} as const;

export const documentDescriptor: SqliteResourceDescriptor = {
	resourceType: "document",
	table: "document",
	tenantColumn: "organization_id",
	idColumn: "id",
	resourceVersionColumn: "version",
	sharingTablePrefix: "document",
	resourceColumns: [],
	resourceFromRow: (row) =>
		trustedResource({ type: "document", id: String(row.id) }, [
			{ type: "organization", id: String(row.organization_id) },
		]),
};
