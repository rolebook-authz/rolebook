import { AccessListingUnavailableError, createSharingClient } from "@rolebook/client";
import { definePolicy, trustedResource } from "@rolebook/core";
import { createSharingHandler } from "@rolebook/server";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
} from "@rolebook/sharing";

const store = createMemoryPolicyStore();
const adapter = createMemorySharingAdapter({
	fencePolicy: store.fence,
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
});
const identity = {
	async resolvePrincipal(input) {
		return principalOf(input);
	},
	// Strict listing pages capture this static in-process identity in the snapshot's turn.
	capturePagePrincipal(input) {
		return { principal: principalOf(input), expiryDependencies: [] };
	},
	async matchesInvitationRecipient() {
		return false;
	},
};
function principalOf(input) {
	return {
		eligible: input.subject.id === "owner",
		subject: input.subject,
		tenantScope: { type: "workspace", id: input.tenantId },
		assignments: [],
		attributes: { email: "owner@example.test" },
	};
}
const definitionFor = (projectAdapter) =>
	defineSharing({
		policy: definePolicy({
			version: "http-runtime",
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
		}),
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
				adapter: projectAdapter,
			},
		},
	});
const sharing = await createVersionedSharing({
	definition: definitionFor(adapter),
	identity,
	invitationTokens: createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
	ids: { next: () => "audit-http" },
	policyStore: store,
});
adapter.seed({
	tenantId: "tenant_a",
	resourceId: "project_1",
	resource: trustedResource({ type: "project", id: "project_1" }),
	owner: { type: "user", id: "owner" },
});
const handler = createSharingHandler({
	sharing,
	basePath: "/api/sharing",
	getContext: async () => ({ tenantId: "tenant_a", actor: { type: "user", id: "owner" } }),
});
const client = createSharingClient({
	baseUrl: "https://app.example.test/api/sharing",
	fetch: (input, init) => handler(new Request(input, init)),
});
const decision = await client.authorize({
	resource: { type: "project", id: "project_1" },
	action: "read",
});
if (!decision.allowed) throw new Error(JSON.stringify(decision));
// The existing listAccessible operation through the installed server and client: a strict page.
const page = await client.listAccessible({ type: "project", action: "read", limit: 10 });
if (page.resources.length !== 1 || !page.exhausted) throw new Error(JSON.stringify(page));
// An adapter without the strict page capability: a typed 503 the installed client decodes, and
// never an internal error report.
const reported = [];
const bare = await createVersionedSharing({
	definition: definitionFor({ ...adapter, runConsistentPage: undefined }),
	identity,
	invitationTokens: createHmacInvitationTokens(
		"rbk1_oe1wXmjxvTfwXThy1jzXH4M-w6LAmTl_QE0iYPS8QfcezDSml",
	),
	clock: { now: () => new Date("2025-01-01T00:00:00.000Z") },
	ids: { next: () => "audit-http-bare" },
	policyStore: store,
});
const bareHandler = createSharingHandler({
	sharing: bare,
	basePath: "/api/sharing",
	getContext: async () => ({ tenantId: "tenant_a", actor: { type: "user", id: "owner" } }),
	onInternalError: (error) => reported.push(error),
});
const bareClient = createSharingClient({
	baseUrl: "https://app.example.test/api/sharing",
	fetch: (input, init) => bareHandler(new Request(input, init)),
});
const refusal = await bareClient
	.listAccessible({ type: "project", action: "read", limit: 10 })
	.catch((error) => error);
if (
	!(refusal instanceof AccessListingUnavailableError) ||
	refusal.reason !== "capability_missing" ||
	reported.length !== 0
)
	throw new Error(`typed listing refusal failed ${String(refusal)} reported=${reported.length}`);
console.log(
	JSON.stringify({
		ok: true,
		client: import.meta.resolve("@rolebook/client"),
		server: import.meta.resolve("@rolebook/server"),
	}),
);
