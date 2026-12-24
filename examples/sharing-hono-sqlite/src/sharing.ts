/**
 * Rolebook Sharing over the same SQLite file as Better Auth.
 *
 * `createSqliteBetterAuthSharing` builds, from Better Auth's own `member` and `user` rows:
 * - the identity every decision resolves through, so a removed member is denied at once;
 * - the membership eligibility fence, which re-proves organization membership against the `member`
 *   table inside every Rolebook write transaction (a grant to, or by, a non-member never commits);
 * - one SQLite storage adapter per descriptor, on the kit's own worker connections.
 */
import type { Database } from "bun:sqlite";
import { createSqliteBetterAuthSharing } from "@rolebook/better-auth/sqlite";
import { createHmacInvitationTokens } from "@rolebook/sharing";
import type { ResourceSharing, SharingResourceConfigurations } from "@rolebook/sharing";
import type { ExampleKeys } from "./config.js";
import { documentDescriptor, policy, resources } from "./document.js";

export async function createSharingKit(database: Database, keys: ExampleKeys) {
	return createSqliteBetterAuthSharing({
		storage: { dialect: "sqlite", database },
		definition: { policy, resources },
		descriptors: { document: documentDescriptor },
		invitationTokens: createHmacInvitationTokens(keys.invitationKey),
		listingCursorKey: keys.listingCursorKey,
	});
}

export type SharingKit = Awaited<ReturnType<typeof createSharingKit>>;
/** The kit's Sharing resource configurations (with adapters), for typing clients and handlers. */
export type KitResources = SharingKit["sharing"] extends ResourceSharing<infer R> ? R : never;

/**
 * The Sharing an HTTP API serves: every operation of the given Sharing, except `issueInvitation`,
 * which would answer the invitation token to the caller. Invitations belong on a server route that
 * hands the token to the application's delivery; this example has none.
 */
export function withoutInvitations<R extends SharingResourceConfigurations>(
	sharing: ResourceSharing<R>,
): ResourceSharing<R> {
	return {
		forTenant(context) {
			const tenant = sharing.forTenant(context);
			return {
				authorize: (input) => tenant.authorize(input),
				permissions: (input) => tenant.permissions(input),
				describeAccess: (input) => tenant.describeAccess(input),
				listAccessible: (input) => tenant.listAccessible(input),
				listAccess: (input) => tenant.listAccess(input),
				auditHistory: (input) => tenant.auditHistory(input),
				explain: (input) => tenant.explain(input),
				execute: async (command) =>
					command.kind === "issueInvitation"
						? { ok: false, code: "FORBIDDEN" }
						: tenant.execute(command),
				...(tenant.conditionalExecution ? { conditionalExecution: true as const } : {}),
			};
		},
	};
}
