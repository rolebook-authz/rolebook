import { definePolicy } from "@rolebook/core";
import {
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	generateInvitationTokenKey,
	type SharingAdapter,
	type TenantIdentityAdapter,
} from "../src/index.js";

/*
 * The ACL recipe's positive commands are type-checked from the docs by
 * scripts/docs/check-snippets.ts. This keeps only the negative case: a command names the
 * public membership label (`reader`), never the policy role it maps to (`document_reader`).
 */

const policy = definePolicy({
	resources: {
		document: {
			actions: ["read", "manage_members", "manage_invitations", "transfer_ownership"],
		},
	},
	roles: {
		document_owner: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:*" }],
		},
		document_reader: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
	},
});

declare const documents: SharingAdapter;
declare const identity: TenantIdentityAdapter;

const tenant = createSharing({
	definition: defineSharing({
		policy,
		resources: {
			document: {
				memberRoles: { reader: "document_reader" },
				ownershipRole: "document_owner",
				actions: { read: "document:read" },
				management: {
					members: "document:manage_members",
					invitations: "document:manage_invitations",
					ownership: "document:transfer_ownership",
				},
				adapter: documents,
			},
		},
	}),
	identity,
	invitationTokens: createHmacInvitationTokens(generateInvitationTokenKey()),
}).forTenant({ tenantId: "tenant_a", actor: { type: "user", id: "alice" } });

await tenant.execute({
	kind: "grantRole",
	resource: { type: "document", id: "doc_a1" },
	subject: { type: "user", id: "bob" },
	// @ts-expect-error the policy role name is not the membership label
	role: "document_reader",
	idempotencyKey: "grant-bob-doc_a1-policy-role",
});
