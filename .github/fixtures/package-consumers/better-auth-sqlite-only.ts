import { Database } from "bun:sqlite";
// A SQLite-only application: `@rolebook/sharing-postgres` and `@rolebook/teams` are not installed.
// The root entry's declarations must resolve without them (skipLibCheck: false).
import {
	type BetterAuthSharingKit,
	createBetterAuthSharing,
	getRolebookMigrations,
	rolebook,
} from "@rolebook/better-auth";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens } from "@rolebook/sharing";

const database = new Database("/srv/app/app.db");

const policy = definePolicy({
	version: "1",
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read", "manage"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});

export const kit: Promise<BetterAuthSharingKit> = createBetterAuthSharing({
	storage: { dialect: "sqlite", database },
	definition: {
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read", manage: "project:manage" },
				management: {
					members: "project:manage",
					invitations: "project:manage",
					ownership: "project:manage",
				},
			},
		},
	},
	descriptors: {
		project: {
			resourceType: "project",
			table: "project",
			tenantColumn: "workspace_id",
			idColumn: "id",
			resourceVersionColumn: "version",
			sharingTablePrefix: "project",
			resourceFromRow: (row) =>
				trustedResource({ type: "project", id: String(row.id) }, [
					{ type: "workspace", id: String(row.workspace_id) },
				]),
		},
	},
	invitationTokens: createHmacInvitationTokens("invitation-key"),
	listingCursorKey: "listing-key",
});

export const plugin = kit.then((value) => rolebook(value));
export const initialize = kit.then((value) => value.adapters.project?.initializeResource);
export const migrations = kit.then((value) =>
	getRolebookMigrations({
		options: { plugins: [rolebook(value)] },
		api: { getSession: async () => null },
	}),
);
