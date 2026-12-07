import { describe, expect, test } from "bun:test";
import { definePolicy, type RoleAssignment, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingAdapter,
} from "../src/index.js";
import { staticPageIdentity, withPageReads } from "./page-hooks.js";

const tenantId = "workspace_a";
const actor = Object.freeze({ type: "user", id: "viewer" });
const owner = Object.freeze({ type: "user", id: "owner" });
const resource = Object.freeze({ type: "project", id: "project_target" });
const policy = definePolicy({
	resources: {
		organization: { actions: ["read"] },
		workspace: { parent: "organization", actions: ["read"] },
		folder: { parent: "workspace", actions: ["read"] },
		project: { parent: "folder", actions: ["read"] },
	},
	roles: {
		project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_reader: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		folder_reader: { scope: "folder", rules: [{ effect: "allow", permission: "project:read" }] },
		workspace_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		organization_reader: {
			scope: "organization",
			rules: [{ effect: "allow", permission: "project:read" }],
		},
		workspace_non_project_reader: {
			scope: "workspace",
			rules: [{ effect: "allow", permission: "workspace:read" }],
		},
	},
});

const ancestors = Object.freeze([
	Object.freeze({ type: "folder", id: "folder_a" }),
	Object.freeze({ type: "workspace", id: tenantId }),
	Object.freeze({ type: "organization", id: "organization_a" }),
]);

type ScopeType = "organization" | "workspace" | "folder" | "project";
type ScopeCase = Readonly<{
	name: string;
	role:
		| "project_reader"
		| "folder_reader"
		| "workspace_reader"
		| "organization_reader"
		| "workspace_non_project_reader";
	type: ScopeType;
	id: string;
	appliesTo: "self" | "descendants";
	allowed: boolean;
	expectedHint: Readonly<{
		includeAllTenantResources: boolean;
		resourceIds: readonly string[];
	}>;
}>;

function assignmentFor(scope: ScopeCase): RoleAssignment {
	return Object.freeze({
		subject: actor,
		role: scope.role,
		scope: Object.freeze({
			resource: Object.freeze({ type: scope.type, id: scope.id }),
			appliesTo: scope.appliesTo,
		}),
	});
}

async function runCase(scope: ScopeCase) {
	const storage = createMemorySharingAdapter();
	const hints: Array<{
		readonly includeAllTenantResources: boolean;
		readonly resourceIds: readonly string[];
	}> = [];
	const adapter: SharingAdapter = withPageReads(
		{
			...storage,
		},
		{
			async listCandidates(input, read) {
				hints.push({
					includeAllTenantResources: input.includeAllTenantResources,
					resourceIds: [...input.resourceIds],
				});
				return read(input);
			},
		},
	);
	storage.seed({
		tenantId,
		resourceId: resource.id,
		resource: trustedResource(resource, ancestors, { visibility: "private" }),
		owner,
	});
	const sharing = createSharing({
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
		identity: staticPageIdentity({
			async resolvePrincipal(input) {
				return Object.freeze({
					eligible: input.tenantId === tenantId && input.subject.id === actor.id,
					subject: actor,
					tenantScope: Object.freeze({ type: "workspace", id: tenantId }),
					assignments: Object.freeze([assignmentFor(scope)]),
				});
			},
			async matchesInvitationRecipient() {
				return false;
			},
		}),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_OmsYaXVezZF4cHAQU37n3R8z1Z_4n-_aPAxMpJkDo5Extk0Ge",
		),
	});
	const tenant = sharing.forTenant({ tenantId, actor });
	const decision = await tenant.authorize({ resource, action: "read" });
	const page = await tenant.listAccessible({ type: "project", action: "read", limit: 10 });
	return { decision, hints, page };
}

describe("listing candidate hints match Core scope applicability", () => {
	test("never omits a resource Core allows across generated scope combinations", async () => {
		const cases: readonly ScopeCase[] = [
			{
				name: "direct project self",
				role: "project_reader",
				type: "project",
				id: resource.id,
				appliesTo: "self",
				allowed: true,
				expectedHint: { includeAllTenantResources: false, resourceIds: [resource.id] },
			},
			{
				name: "direct project descendants",
				role: "project_reader",
				type: "project",
				id: resource.id,
				appliesTo: "descendants",
				allowed: true,
				expectedHint: { includeAllTenantResources: false, resourceIds: [resource.id] },
			},
			{
				name: "other direct project",
				role: "project_reader",
				type: "project",
				id: "project_other",
				appliesTo: "self",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: ["project_other"] },
			},
			{
				name: "folder self",
				role: "folder_reader",
				type: "folder",
				id: "folder_a",
				appliesTo: "self",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: [] },
			},
			{
				name: "folder descendants",
				role: "folder_reader",
				type: "folder",
				id: "folder_a",
				appliesTo: "descendants",
				allowed: true,
				expectedHint: { includeAllTenantResources: true, resourceIds: [] },
			},
			{
				name: "unrelated folder descendants",
				role: "folder_reader",
				type: "folder",
				id: "folder_other",
				appliesTo: "descendants",
				allowed: false,
				expectedHint: { includeAllTenantResources: true, resourceIds: [] },
			},
			{
				name: "tenant workspace self",
				role: "workspace_reader",
				type: "workspace",
				id: tenantId,
				appliesTo: "self",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: [] },
			},
			{
				name: "tenant workspace descendants",
				role: "workspace_reader",
				type: "workspace",
				id: tenantId,
				appliesTo: "descendants",
				allowed: true,
				expectedHint: { includeAllTenantResources: true, resourceIds: [] },
			},
			{
				name: "other workspace descendants",
				role: "workspace_reader",
				type: "workspace",
				id: "workspace_other",
				appliesTo: "descendants",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: [] },
			},
			{
				name: "tenant organization descendants",
				role: "organization_reader",
				type: "organization",
				id: "organization_a",
				appliesTo: "descendants",
				allowed: true,
				expectedHint: { includeAllTenantResources: true, resourceIds: [] },
			},
			{
				name: "organization self",
				role: "organization_reader",
				type: "organization",
				id: "organization_a",
				appliesTo: "self",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: [] },
			},
			{
				name: "unrelated organization descendants",
				role: "organization_reader",
				type: "organization",
				id: "organization_other",
				appliesTo: "descendants",
				allowed: false,
				expectedHint: { includeAllTenantResources: true, resourceIds: [] },
			},
			{
				name: "role without the requested permission",
				role: "workspace_non_project_reader",
				type: "workspace",
				id: tenantId,
				appliesTo: "descendants",
				allowed: false,
				expectedHint: { includeAllTenantResources: false, resourceIds: [] },
			},
		];

		for (const scope of cases) {
			const { decision, hints, page } = await runCase(scope);
			expect(hints, scope.name).toHaveLength(1);
			const hint = hints[0];
			if (!hint) throw new Error(`missing candidate hint for ${scope.name}`);
			expect(decision.allowed, scope.name).toBe(scope.allowed);
			expect(hint, scope.name).toEqual(scope.expectedHint);
			const targetIsHinted =
				hint.includeAllTenantResources || hint.resourceIds.includes(resource.id);
			expect(
				page.resources.some(({ resource: candidate }) => candidate.id === resource.id),
				scope.name,
			).toBe(scope.allowed);
			if (decision.allowed) expect(targetIsHinted, scope.name).toBe(true);
		}
	});
});
