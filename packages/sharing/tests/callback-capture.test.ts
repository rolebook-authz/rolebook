import { expect, test } from "bun:test";
import { definePolicy, trustedResource } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createMemorySharingAdapter,
	createSharing,
	defineSharing,
	type TenantIdentityAdapter,
} from "../src/index.js";

const tenantId = "workspace-a";
const owner = { type: "user", id: "owner" } as const;
const viewer = { type: "user", id: "viewer" } as const;
const editor = { type: "user", id: "editor" } as const;
const project = { type: "project", id: "project-a" } as const;

function identity(eligible: boolean): TenantIdentityAdapter {
	return {
		async resolvePrincipal(input) {
			return {
				eligible: eligible && input.tenantId === tenantId,
				subject: input.subject,
				tenantScope: { type: "workspace", id: input.tenantId },
				assignments: [],
			};
		},
		async matchesInvitationRecipient() {
			return false;
		},
	};
}

const policy = definePolicy({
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
});

test("uses the identity adapter and token protector captured at construction on every path", async () => {
	const adapter = createMemorySharingAdapter();
	adapter.seed({ tenantId, resourceId: project.id, resource: trustedResource(project), owner });
	const options = {
		definition: defineSharing({
			policy,
			resources: {
				project: {
					memberRoles: { viewer: "project_viewer" },
					ownershipRole: "project_owner",
					actions: { read: "project:read" },
					management: {
						members: "project:manage",
						invitations: "project:manage",
						ownership: "project:manage",
					},
					adapter,
				},
			},
		}),
		identity: identity(true),
		invitationTokens: createHmacInvitationTokens(
			"rbk1_UvNyKRAnFVmx9QPL6mTHuEl2tAQEEoNa5PrjfgNr7Bg_fZ2oZ",
		),
	};
	const sharing = createSharing(options);
	const grant = (subject: { readonly type: string; readonly id: string }) =>
		sharing.forTenant({ tenantId, actor: owner }).execute({
			kind: "grantRole",
			resource: project,
			subject,
			role: "viewer",
			idempotencyKey: `grant-${subject.id}`,
		});
	// Commit one command under the original protector before swapping anything, so the replay
	// below is fingerprinted by the captured protector against a record it made.
	await expect(grant(viewer)).resolves.toMatchObject({ ok: true, code: "APPLIED" });
	// Changing the caller's options afterwards must not reach the instance: a live identity lookup
	// would make the actor ineligible, and a live protector would fingerprint the replay with the
	// replacement key and report the recorded command as a conflict.
	options.identity = identity(false);
	options.invitationTokens = createHmacInvitationTokens(
		"rbk1_LSh68Mn0DC24tKuSQb8srN-mgnYK7kGwHykGm6bB4hUbkMSe-",
	);
	await expect(grant(viewer)).resolves.toMatchObject({ ok: true, code: "ALREADY_APPLIED" });
	await expect(grant(editor)).resolves.toMatchObject({ ok: true, code: "APPLIED" });
});
