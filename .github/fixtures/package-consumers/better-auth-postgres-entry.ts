// `@rolebook/better-auth/postgres` in a PostgreSQL-only application (`@rolebook/sharing-sqlite` and
// `@rolebook/teams` absent): the kit's adapters are `PostgresSharingAdapter`, so transaction-bound
// lifecycle work type-checks with the backend's branded transaction; SQLite storage is refused.
import { createPostgresBetterAuthSharing } from "@rolebook/better-auth/postgres";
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
	const kit = await createPostgresBetterAuthSharing({
		...shared,
		storage: { dialect: "postgres", pool, executor: createPgExecutor(pool) },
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

export function wrongDialect(database: object) {
	return createPostgresBetterAuthSharing({
		...shared,
		// @ts-expect-error the PostgreSQL entry accepts only PostgreSQL storage
		storage: { dialect: "sqlite", database },
		descriptors: {} as never,
	});
}
