import { Database } from "bun:sqlite";
// `@rolebook/better-auth/sqlite` in a SQLite-only application (`@rolebook/sharing-postgres` and
// `@rolebook/teams` absent): the kit's adapters are `SqliteSharingAdapter`, so transaction-bound
// lifecycle work type-checks with the backend's immediate transaction; PostgreSQL storage is refused.
import { createSqliteBetterAuthSharing } from "@rolebook/better-auth/sqlite";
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

const resources = {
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
} as const;

const shared = {
	definition: { policy, resources },
	invitationTokens: createHmacInvitationTokens("invitation-key"),
	listingCursorKey: "listing-key",
};

export async function lifecycle() {
	const kit = await createSqliteBetterAuthSharing({
		...shared,
		storage: { dialect: "sqlite", database },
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
	});
	return kit.adapters.project.withLifecycleTransaction((transaction) =>
		kit.adapters.project.initializeResourceInTransaction(transaction, {
			tenantId: "t",
			resourceId: "r",
			owner: { type: "user", id: "u" },
			actor: { type: "user", id: "u" },
			occurredAt: new Date(),
		}),
	);
}

export function wrongDialect(pool: object) {
	return createSqliteBetterAuthSharing({
		...shared,
		// @ts-expect-error the SQLite entry accepts only SQLite storage
		storage: { dialect: "postgres", pool, executor: {} as never },
		descriptors: {} as never,
	});
}
