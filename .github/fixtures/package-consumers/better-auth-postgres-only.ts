// A PostgreSQL-only application: `@rolebook/sharing-sqlite` and `@rolebook/teams` are not installed.
// The root entry's declarations must resolve without them (skipLibCheck: false).
import {
	type BetterAuthSharingKit,
	createBetterAuthSharing,
	getRolebookMigrations,
	rolebook,
} from "@rolebook/better-auth";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import { createPgExecutor } from "@rolebook/sharing-postgres";

declare const pool: Parameters<typeof createPgExecutor>[0];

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
	storage: { dialect: "postgres", pool, executor: createPgExecutor(pool), policyStore: {} },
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
			table: ["app", "project"],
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
