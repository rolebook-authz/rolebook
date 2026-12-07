/*
 * Closure F4: package-root declaration proof for the public hierarchy command-configuration API.
 * Imports ONLY `@rolebook/core` and `@rolebook/sharing` (resolved through the package `exports` to the
 * BUILT declarations in dist/, never `../src`). Compile-only: it makes no command execution,
 * hierarchy read or first-party runtime construction part of the public contract.
 */
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	defineHierarchyCommands,
	type HierarchyCommands,
	type HierarchyTypeGraph,
	hierarchyTypeGraph,
	type SharingAdapter,
} from "@rolebook/sharing";

const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "enroll", "activate", "release", "repair"],
		},
		folder: { actions: ["read", "manage", "create", "add", "remove", "delete", "move"] },
		document: { parent: "folder", actions: ["read", "manage", "delete", "move"] },
	},
	roles: {
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
});

// 1. policy → policy-derived graph → validated command configuration.
const graph: HierarchyTypeGraph = hierarchyTypeGraph(policy.resources);
const declared: boolean = graph.declared("document");
const parent: string | undefined = graph.parentOf("document");
const recursive: boolean = graph.recursive("folder");
export const commands: HierarchyCommands = defineHierarchyCommands(policy, graph, {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: {
		folder: {
			delete: "folder:delete",
			move: "folder:move",
			createChild: "folder:create",
			addChild: "folder:add",
			removeChild: "folder:remove",
		},
		document: { delete: "document:delete", move: "document:move" },
	},
});
export const facts = { declared, parent, recursive };

// 2. A minimal third-party adapter, contextually typed, that never constructs or imports the
// first-party internal `hierarchy` input (it simply ignores it).
const unavailable = async (): Promise<never> => {
	throw new Error("not implemented in this compile-only proof");
};
export const adapter: SharingAdapter = {
	async readAccess(input) {
		const tenant: string = input.tenantId;
		void tenant;
		return undefined;
	},
	async readAccessBatch(input) {
		const ids: readonly string[] = input.resourceIds;
		void ids;
		return [];
	},
	readInvitation: unavailable,
	listPendingInvitations: unavailable,
	listAuditEvents: unavailable,
	readMutationIdempotency: unavailable,
	applyMutation: unavailable,
	listCandidates: unavailable,
	resourceDeleted: unavailable,
	resourceMoved: unavailable,
};
export const owner: ResourceRef = { type: "user", id: "owner" };

// 3. The exported graph contract is genuinely checked: a fake graph missing `recursive` is refused.
defineHierarchyCommands(
	policy,
	// @ts-expect-error a graph must implement declared, parentOf and recursive
	{ declared: () => true, parentOf: () => undefined },
	{ bootstrap: commands.bootstrap, types: {} },
);
