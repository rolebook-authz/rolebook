// The installed Sharing family, served in-process for the @rolebook/react fixtures: a real
// createSharing instance on the memory adapter, the real Fetch handler, and the real client.
import { createSharingClient } from "@rolebook/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler } from "@rolebook/server";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
} from "@rolebook/sharing";

export const project = { type: "project", id: "project_1" };
const people = new Set(["owner", "viewer", "newcomer"]);

export function serveSharing() {
	const adapter = createMemorySharingAdapter({
		fenceEligibleSubjects: ({ subjects }) => subjects.every((subject) => people.has(subject.id)),
	});
	const identity = {
		async resolvePrincipal(input) {
			return {
				eligible: input.tenantId === "tenant_a" && people.has(input.subject.id),
				subject: { ...input.subject, attributes: { email: `${input.subject.id}@example.test` } },
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
	const sharing = createSharing({
		definition: defineSharing({
			policy: definePolicy({
				version: "react-runtime",
				resources: { project: { actions: ["read", "manage"] } },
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
			}),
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
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(
			"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
		),
	});
	adapter.seed({
		tenantId: "tenant_a",
		resourceId: project.id,
		resource: trustedResource(project),
		owner: { type: "user", id: "owner" },
		memberships: [{ subject: { type: "user", id: "viewer" }, role: "viewer" }],
	});
	const handler = createSharingHandler({
		sharing,
		basePath: "/api/sharing",
		getContext: async () => ({ tenantId: "tenant_a", actor: { type: "user", id: "owner" } }),
	});
	const state = { executes: 0, dropNext: false };
	const client = createSharingClient({
		baseUrl: "https://app.example.test/api/sharing",
		fetch: async (input, init) => {
			const request = new Request(input, init);
			if (!input.endsWith("/v1/sharing.execute")) return handler(request);
			state.executes += 1;
			const response = await handler(request);
			if (!state.dropNext) return response;
			// Applied by the real handler, answer lost on the way back.
			state.dropNext = false;
			return new Response("Bad gateway", { status: 502 });
		},
	});
	return { client, state };
}

export function check(condition, message) {
	if (!condition) throw new Error(`react runtime check failed: ${message}`);
}
