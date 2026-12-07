/**
 * Run with Node, not Bun. Bun's `performance.now` works when detached from its receiver;
 * Node throws `ERR_INVALID_THIS`. This process must not inject `monotonicNow`.
 * Preload `./node-resolve-rolebook.ts` so `@rolebook/core`, including the copy imported by the
 * built sharing package, is the workspace build. Installed-package coverage does not use it.
 */
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
} from "../dist/index.js";

const store = createMemoryPolicyStore();
const adapter = createMemorySharingAdapter({
	fencePolicy: store.fence,
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
});
const policy = definePolicy({
	version: "node-smoke",
	resources: { project: { actions: ["read"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:*" }],
		},
		project_viewer: {
			scope: "project",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
	},
} as never);
const sharing = await createVersionedSharing({
	definition: defineSharing({
		policy,
		resources: {
			project: {
				memberRoles: { viewer: "project_viewer" },
				ownershipRole: "project_owner",
				actions: { read: "project:read" },
				management: {
					members: "project:read",
					invitations: "project:read",
					ownership: "project:read",
				},
				adapter,
			},
		},
	}),
	identity: {
		async resolvePrincipal(input) {
			return {
				eligible: input.subject.id === "owner",
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
				attributes: { email: `${input.subject.id}@example.test` },
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	},
	invitationTokens: createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
	ids: (() => {
		let next = 0;
		return { next: () => `audit-${++next}` };
	})(),
	policyStore: store,
});
adapter.seed({
	tenantId: "tenant_a",
	resourceId: "project_1",
	resource: trustedResource({ type: "project", id: "project_1" }),
	owner: { type: "user", id: "owner" },
});
const decision = await sharing
	.forTenant({ tenantId: "tenant_a", actor: { type: "user", id: "owner" } })
	.authorize({ resource: { type: "project", id: "project_1" }, action: "read" });
if (!decision.allowed) throw new Error(`expected allow, got ${decision.code}`);
console.log(
	JSON.stringify({
		allowed: true,
		generation: sharing.current().generation,
	}),
);
