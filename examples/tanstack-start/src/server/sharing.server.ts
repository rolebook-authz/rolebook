/**
 * Rolebook Sharing over the same SQLite file as Better Auth, composed for Node.
 *
 * `rolebook(kit)` from `@rolebook/better-auth` needs Bun for SQLite, so this app builds the same
 * parts by hand: the Better Auth identity adapter, the SQLite storage adapter on a `node:sqlite`
 * executor, and a membership fence that checks Better Auth's `member` table again inside every
 * Rolebook write transaction.
 */
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	type ResourceSharing,
	type SharingResourceConfigurations,
} from "@rolebook/sharing";
import { createBetterAuthIdentityAdapter } from "@rolebook/sharing-better-auth";
import {
	createSqliteMembershipEligibilityFence,
	createSqliteSharingAdapter,
} from "@rolebook/sharing-sqlite";
import type { ExampleKeys } from "./config.server.ts";
import type { Executor } from "./database.server.ts";
import type { Directory } from "./directory.server.ts";
import { documentConfiguration, documentDescriptor, policy } from "./policy.server.ts";

export function createDocumentAdapter(executor: Executor) {
	return createSqliteSharingAdapter({
		executor,
		resource: documentDescriptor,
		lockEligibleSubjects: createSqliteMembershipEligibilityFence({
			table: "member",
			tenantColumn: "organizationId",
			subjectIdColumn: "userId",
		}),
	});
}

export function createDocumentSharing(options: {
	readonly adapter: ReturnType<typeof createDocumentAdapter>;
	readonly directory: Directory;
	readonly keys: ExampleKeys;
}) {
	return createSharing({
		definition: defineSharing({
			policy,
			resources: { document: { ...documentConfiguration, adapter: options.adapter } },
		}),
		identity: createBetterAuthIdentityAdapter({ directory: options.directory }),
		invitationTokens: createHmacInvitationTokens(options.keys.invitationKey),
	});
}

export type DocumentSharing = ReturnType<typeof createDocumentSharing>;

/**
 * The Sharing the HTTP API serves. It refuses `issueInvitation`, which would answer the invitation
 * token to the browser: this example has no way to deliver one. It passes on every method that a
 * tenant always has and leaves the optional ones out, so the API does not offer those.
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
				// `command` is still the caller's JSON here, and can be missing. `tenant` checks it.
				execute: async (command) =>
					command?.kind === "issueInvitation"
						? { ok: false, code: "FORBIDDEN" }
						: tenant.execute(command),
				...(tenant.conditionalExecution ? { conditionalExecution: true as const } : {}),
			};
		},
	};
}
