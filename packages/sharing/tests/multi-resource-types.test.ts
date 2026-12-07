import { describe, expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";
import { withPageReads } from "./page-hooks.js";
import { staticPageIdentity } from "./page-hooks.js";

const tenantA = "workspace-a";
const tenantB = "workspace-b";
const owner = { type: "user", id: "owner" } as const;
const editor = { type: "user", id: "editor" } as const;
const contributor = { type: "user", id: "contributor" } as const;

function trackedAdapter() {
	const adapter = createMemorySharingAdapter();
	const reads: string[] = [];
	const mutations: string[] = [];
	const lists: string[] = [];
	const tracked: SharingAdapter = withPageReads(
		{
			...adapter,
			async readAccess(input) {
				reads.push(`${input.tenantId}:${input.resourceId}`);
				return adapter.readAccess(input);
			},
			async applyMutation(input) {
				mutations.push(`${input.tenantId}:${input.resourceId}`);
				return adapter.applyMutation(input);
			},
		},
		{
			async listCandidates(input, read) {
				lists.push(`${input.tenantId}:${input.principals[0]?.id}`);
				return read(input);
			},
		},
	);
	return { adapter, tracked, reads, mutations, lists };
}

const identity: TenantIdentityAdapter = staticPageIdentity({
	async resolvePrincipal({ tenantId, subject }) {
		const known = [owner, editor, contributor].find(
			(candidate) => candidate.type === subject.type && candidate.id === subject.id,
		);
		return {
			eligible: (tenantId === tenantA || tenantId === tenantB) && known !== undefined,
			subject: known ?? subject,
			tenantScope: { type: "workspace", id: tenantId },
			assignments: [],
		};
	},
	async matchesInvitationRecipient() {
		return false;
	},
});

describe("sharing with multiple resource types", () => {
	test("routes isolated project and folder sharing through their typed adapters", async () => {
		const projects = trackedAdapter();
		const folders = trackedAdapter();
		for (const [tenantId, resourceId] of [
			[tenantA, "same-id"],
			[tenantA, "project-two"],
			[tenantB, "same-id"],
		] as const) {
			projects.adapter.seed({
				tenantId,
				resourceId,
				resource: trustedResource({ type: "project", id: resourceId }, [], {}),
				owner,
			});
		}
		for (const [tenantId, resourceId] of [
			[tenantA, "same-id"],
			[tenantA, "folder-two"],
			[tenantB, "same-id"],
		] as const) {
			folders.adapter.seed({
				tenantId,
				resourceId,
				resource: trustedResource({ type: "folder", id: resourceId }, [], {}),
				owner,
			});
		}

		const policy = definePolicy({
			resources: {
				project: {
					actions: ["view", "manage_members", "manage_invitations", "transfer_ownership"],
				},
				folder: {
					actions: ["browse", "manage_members", "manage_invitations", "transfer_ownership"],
				},
			},
			roles: {
				project_owner: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:*" }],
				},
				project_editor: {
					scope: "project",
					rules: [{ effect: "allow", permission: "project:view" }],
				},
				folder_owner: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:*" }],
				},
				folder_contributor: {
					scope: "folder",
					rules: [{ effect: "allow", permission: "folder:browse" }],
				},
			},
		});
		const sharing = createSharing({
			definition: defineSharing({
				policy,
				resources: {
					project: {
						memberRoles: { editor: "project_editor" },
						ownershipRole: "project_owner",
						actions: { view: "project:view" },
						management: {
							members: "project:manage_members",
							invitations: "project:manage_invitations",
							ownership: "project:transfer_ownership",
						},
						adapter: projects.tracked,
					},
					folder: {
						memberRoles: { contributor: "folder_contributor" },
						ownershipRole: "folder_owner",
						actions: { browse: "folder:browse" },
						management: {
							members: "folder:manage_members",
							invitations: "folder:manage_invitations",
							ownership: "folder:transfer_ownership",
						},
						adapter: folders.tracked,
					},
				},
			}),
			identity,
			invitationTokens: createHmacInvitationTokens(
				"rbk1_hHYN6W9axDkRYlCwFUYyt3l2cvFJyHB_u3CI9nETnLMgUI7cv",
			),
		});

		const ownerInTenantA = sharing.forTenant({ tenantId: tenantA, actor: owner });
		await expect(
			ownerInTenantA.execute({
				kind: "grantRole",
				resource: { type: "project", id: "same-id" },
				subject: editor,
				role: "editor",
				idempotencyKey: "grant-project-same-id",
			}),
		).resolves.toMatchObject({ ok: true });
		await expect(
			ownerInTenantA.execute({
				kind: "grantRole",
				resource: { type: "project", id: "project-two" },
				subject: editor,
				role: "editor",
				idempotencyKey: "grant-project-two",
			}),
		).resolves.toMatchObject({ ok: true });
		await expect(
			ownerInTenantA.execute({
				kind: "grantRole",
				resource: { type: "folder", id: "same-id" },
				subject: contributor,
				role: "contributor",
				idempotencyKey: "grant-folder-same-id",
			}),
		).resolves.toMatchObject({ ok: true });
		await expect(
			ownerInTenantA.execute({
				kind: "grantRole",
				resource: { type: "folder", id: "folder-two" },
				subject: contributor,
				role: "contributor",
				idempotencyKey: "grant-folder-two",
			}),
		).resolves.toMatchObject({ ok: true });

		const editorInTenantA = sharing.forTenant({ tenantId: tenantA, actor: editor });
		await expect(
			editorInTenantA.authorize({
				resource: { type: "project", id: "same-id" },
				action: "view",
			}),
		).resolves.toMatchObject({ allowed: true });
		await expect(
			editorInTenantA.authorize({
				resource: { type: "folder", id: "same-id" },
				action: "browse",
			}),
		).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		await expect(
			sharing.forTenant({ tenantId: tenantB, actor: editor }).authorize({
				resource: { type: "project", id: "same-id" },
				action: "view",
			}),
		).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });
		await expect(
			sharing.forTenant({ tenantId: tenantB, actor: contributor }).authorize({
				resource: { type: "folder", id: "same-id" },
				action: "browse",
			}),
		).resolves.toMatchObject({ allowed: false, code: "NOT_FOUND_OR_DENIED" });

		await expect(
			editorInTenantA.listAccessible({ type: "project", action: "view", limit: 10 }),
		).resolves.toMatchObject({
			resources: [
				{ resource: { type: "project", id: "project-two" } },
				{ resource: { type: "project", id: "same-id" } },
			],
		});
		await expect(
			editorInTenantA.listAccessible({ type: "folder", action: "browse", limit: 10 }),
		).resolves.toMatchObject({ resources: [] });
		await expect(
			sharing
				.forTenant({ tenantId: tenantA, actor: contributor })
				.listAccessible({ type: "folder", action: "browse", limit: 10 }),
		).resolves.toMatchObject({
			resources: [
				{ resource: { type: "folder", id: "folder-two" } },
				{ resource: { type: "folder", id: "same-id" } },
			],
		});

		expect(projects.mutations).toEqual([`${tenantA}:same-id`, `${tenantA}:project-two`]);
		expect(folders.mutations).toEqual([`${tenantA}:same-id`, `${tenantA}:folder-two`]);
		expect(projects.reads).toContain(`${tenantA}:same-id`);
		expect(folders.reads).toContain(`${tenantA}:same-id`);
		expect(new Set(projects.lists)).toEqual(new Set([`${tenantA}:editor`]));
		expect(new Set(folders.lists)).toEqual(
			new Set([`${tenantA}:editor`, `${tenantA}:contributor`]),
		);
	});
});
