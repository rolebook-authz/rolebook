# Test custom roles and versions

Tests use `createMemoryPolicyStore()` and pass its `fence` as `fencePolicy` to `createMemorySharingAdapter()`, so the memory adapter is fenced like the real one. Use both only in tests. With Vitest or Jest, change only the import line.

```ts file=authz/custom-roles.test.ts
import { expect, test } from "bun:test";
import {
	createHmacInvitationTokens,
	createMemoryPolicyStore,
	createMemorySharingAdapter,
	createVersionedSharing,
	defineSharing,
	generateInvitationTokenKey,
	generateListingCursorKey,
	type TenantIdentityAdapter,
} from "@rolebook/sharing";
import { definePolicy, trustedResource } from "@rolebook/core";
import { policy } from "./policy";

const operator = { type: "operator", id: "ops_1" };
const owner = { type: "user", id: "alice" };
const member = { type: "user", id: "bob" };
const project = { type: "project", id: "p1" } as const;
const members: Record<string, readonly string[]> = { w1: ["alice", "bob"], w2: ["alice", "bob"] };
const eligible = (tenantId: string, id: string) => members[tenantId]?.includes(id) === true;

const identity: TenantIdentityAdapter = {
	resolvePrincipal: async ({ tenantId, subject }) => ({
		eligible: subject.type === "user" && eligible(tenantId, subject.id),
		subject: { type: subject.type, id: subject.id },
		tenantScope: { type: "workspace", id: tenantId },
		assignments: [],
	}),
	matchesInvitationRecipient: async ({ principal, recipient }) =>
		principal.eligible === true &&
		recipient.type === "subject" &&
		recipient.subject.type === principal.subject.type &&
		recipient.subject.id === principal.subject.id,
};

async function setup() {
	const store = createMemoryPolicyStore();
	const adapter = createMemorySharingAdapter({
		fencePolicy: store.fence,
		fenceEligibleSubjects: ({ tenantId, subjects }) =>
			subjects.every((subject) => subject.type === "user" && eligible(tenantId, subject.id)),
	});
	for (const [tenantId, status] of [
		["w1", "draft"],
		["w2", "draft"],
		["w1", "published"],
	] as const) {
		const id = status === "published" ? "p2" : "p1";
		adapter.seed({
			tenantId,
			resourceId: id,
			resource: trustedResource({ type: "project", id }, [{ type: "workspace", id: tenantId }], {
				status,
			}),
			owner,
		});
	}
	const sharing = await createVersionedSharing({
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { editor: "project_editor", viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read", update: "project:update" },
					management: {
						members: "project:manage_members",
						invitations: "project:manage_invitations",
						ownership: "project:transfer_ownership",
					},
					adapter,
				},
			},
		}),
		identity,
		invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
		listingCursorKey: generateListingCursorKey(),
		policyStore: store,
	});
	return sharing;
}

async function defineDraftEditor(sharing: Awaited<ReturnType<typeof setup>>) {
	const listed = await sharing.customRoles.list({ tenantId: "w1" });
	if (!listed.ok) throw new Error(listed.code);
	return sharing.customRoles.define({
		tenantId: "w1",
		resourceType: "project",
		name: "custom:draft_editor",
		template: "editor",
		rules: [
			{ effect: "allow", permission: "project:read" },
			{
				effect: "allow",
				permission: "project:update",
				where: { fact: "resource.status", operator: "equals", value: "draft" },
			},
		],
		expectedRevision: listed.revision,
		actor: operator,
	});
}

test("a custom role within its template is granted and decides as written", async () => {
	const sharing = await setup();
	expect((await defineDraftEditor(sharing)).ok).toBe(true);
	const ownerSession = sharing.forTenant({ tenantId: "w1", actor: owner });
	for (const [id, key] of [
		["p1", "grant-1"],
		["p2", "grant-2"],
	] as const) {
		const granted = await ownerSession.execute({
			kind: "grantRole",
			resource: { type: "project", id },
			subject: member,
			role: "custom:draft_editor",
			idempotencyKey: key,
		});
		expect(granted.code).toBe("APPLIED");
	}
	const memberSession = sharing.forTenant({ tenantId: "w1", actor: member });
	const draft = await memberSession.authorize({ resource: project, action: "update" });
	expect(draft.allowed).toBe(true);
	const published = await memberSession.authorize({
		resource: { type: "project", id: "p2" },
		action: "update",
	});
	expect(published.allowed).toBe(false);
});

test("a custom role above its template is refused", async () => {
	const sharing = await setup();
	const defined = await sharing.customRoles.define({
		tenantId: "w1",
		resourceType: "project",
		name: "custom:member_manager",
		template: "editor",
		rules: [{ effect: "allow", permission: "project:manage_members" }],
		expectedRevision: "0",
		actor: operator,
	});
	expect(defined).toEqual({
		ok: false,
		code: "CEILING_EXCEEDED",
		permissions: ["project:manage_members"],
	});
});

test("another tenant does not know the label", async () => {
	const sharing = await setup();
	expect((await defineDraftEditor(sharing)).ok).toBe(true);
	const granted = await sharing.forTenant({ tenantId: "w2", actor: owner }).execute({
		kind: "grantRole",
		resource: project,
		subject: member,
		role: "custom:draft_editor",
		idempotencyKey: "grant-w2",
	});
	expect(granted.code).toBe("ROLE_NOT_ALLOWED");
});

test("a published draft takes effect, and a stale generation is refused", async () => {
	const sharing = await setup();
	// The empty store activated the code policy as generation "1".
	const reviewed = sharing.current().generation;
	expect(reviewed).toBe("1");
	// The draft: the same policy, except that viewers may also update.
	const viewersEdit = definePolicy({
		version: "1.1.0",
		resources: {
			workspace: { actions: ["read"] },
			project: {
				parent: "workspace",
				actions: ["read", "update", "manage_members", "manage_invitations", "transfer_ownership"],
			},
		},
		roles: {
			workspace_member: {
				scope: "workspace",
				rules: [{ effect: "allow", permission: "workspace:read" }],
			},
			project_owner: { scope: "project", rules: [{ effect: "allow", permission: "project:*" }] },
			project_editor: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:update" },
				],
			},
			project_viewer: {
				scope: "project",
				rules: [
					{ effect: "allow", permission: "project:read" },
					{ effect: "allow", permission: "project:update" },
				],
			},
		},
	});
	const saved = await sharing.policies.saveDraft({ policy: viewersEdit, actor: operator });
	if (!saved.ok) throw new Error(saved.code);
	expect((await sharing.policies.diff({ from: "active", to: saved.digest })).ok).toBe(true);
	const published = await sharing.policies.publish({
		digest: saved.digest,
		expectedGeneration: reviewed,
		actor: operator,
	});
	expect(published.ok).toBe(true);
	const again = await sharing.policies.publish({
		digest: saved.digest,
		expectedGeneration: reviewed,
		actor: operator,
	});
	expect(again).toEqual({ ok: false, code: "GENERATION_CONFLICT", activeGeneration: "2" });
	const ownerSession = sharing.forTenant({ tenantId: "w1", actor: owner });
	await ownerSession.execute({
		kind: "grantRole",
		resource: project,
		subject: member,
		role: "viewer",
		idempotencyKey: "grant-viewer",
	});
	const decision = await sharing
		.forTenant({ tenantId: "w1", actor: member })
		.authorize({ resource: project, action: "update" });
	expect(decision.allowed).toBe(true);
});
```

Add one test per operator route that a tenant user's session answers 404, in the style of the app's route tests.
