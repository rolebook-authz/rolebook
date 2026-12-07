import { createHash } from "node:crypto";
import {
	canonicalPolicyJson,
	canonicalValueJson,
	definePolicy,
	type RolebookPolicy,
} from "@rolebook/core";
import type { ActivationInput } from "@rolebook/sharing/internal/transaction-runtime";

/** Compiled before/after inputs used by both SQL activation suites. */
export function readmissionPolicies(policy: RolebookPolicy, change: string) {
	const role = "rolebook.custom.folder.special";
	const baseline = definePolicy({
		version: "base",
		resources: policy.resources,
		roles: {
			...policy.roles,
			folder_viewer: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "folder:*" },
					{ effect: "deny", permission: "document:read", fields: ["secret"] },
				],
			},
			[role]: { scope: "folder", rules: [{ effect: "allow", permission: "document:read" }] },
			"rolebook.custom.tenant_admin.flat": { scope: "tenant_admin", rules: [] },
		},
	} as never);
	const view = {
		resourceType: "folder",
		name: "custom:special" as const,
		template: "viewer",
		status: "available" as const,
	};
	const views = [view];
	const before: Partial<ActivationInput> = { policy: baseline, customRoleViews: views };
	const roles = { ...baseline.roles };
	const resources = { ...baseline.resources };
	const after: Partial<ActivationInput> = { ...before };
	if (change === "flat-policy-edit") roles.operator = { scope: "tenant_admin", rules: [] };
	if (change === "flat-custom-role-edit")
		roles["rolebook.custom.tenant_admin.flat"] = {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:enroll" }],
		};
	if (["remove-ancestor-deny", "expired-reaching-grant", "swap-receipt-semantics"].includes(change))
		roles.folder_viewer = { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] };
	if (change === "change-rule-fields")
		roles.folder_viewer = {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "deny", permission: "document:read", fields: ["title"] },
			],
		};
	if (change === "wildcard-new-action" && resources.folder)
		resources.folder = { ...resources.folder, actions: ["read", "share", "export"] };
	return {
		before,
		after: {
			...after,
			policy: definePolicy({ version: "next", roles, resources } as never),
			...(change === "custom-template-swap"
				? { customRoleViews: [{ ...view, template: "sharer" }] }
				: {}),
			...(change === "management-after-inventory"
				? {
						configurations: (type: string) =>
							({
								memberRoles:
									type === "folder"
										? { viewer: "folder_viewer", sharer: "folder_sharer" }
										: { viewer: "document_viewer" },
								ownershipRole: `${type}_owner`,
								management: { inspect: `${type}:read` },
							}) as ReturnType<ActivationInput["configurations"]>,
					}
				: {}),
		},
	};
}

/** Reconstruct the legacy receipt using its original inventory scope and preimage format. */
export function legacyReceiptDigest(
	header: Readonly<Record<string, unknown>>,
	input: ActivationInput,
	bootstrapDescriptorDigest: string,
) {
	const policyIdentity = [
		["policyStoreId", header.policy_store_id],
		["activeGeneration", String(header.policy_generation)],
		["activeDigest", header.policy_active_digest],
		["catalogGeneration", String(header.policy_catalog_generation)],
		["controlProfileId", header.policy_control_profile_id],
		["tenantRolesRevision", String(header.tenant_roles_revision)],
	];
	const receipt = {
		receiptVersion: 3,
		policyIdentity,
		bootstrapDescriptorDigest,
		tenantId: input.tenantId,
		authorityEpoch: input.authorityEpoch,
		priorLifecycle: String(header.lifecycle_generation),
		lifecycleGeneration: String(BigInt(String(header.lifecycle_generation)) + 1n),
		policyGeneration: input.expectedPolicy.generation,
		tenantRolesRevision: input.expectedPolicy.tenantRolesRevision,
		configurationGeneration: input.configurationGeneration,
		membershipRevision: String(header.membership_revision),
		rowsScanned: "0",
	};
	const hash = (value: unknown) =>
		`sha256:${createHash("sha256").update(canonicalValueJson(value)).digest("hex")}`;
	const relations = input.relations.map((r) => [r.sharingTablePrefix, r.resourceType]).sort();
	const configurations = [...new Set(input.relations.map((r) => r.resourceType))]
		.sort()
		.map((type) => {
			const config = input.configurations(type);
			return [
				type,
				config
					? {
							memberRoles: Object.entries(config.memberRoles).sort(),
							ownershipRole: config.ownershipRole,
						}
					: null,
			];
		});
	return hash({
		...receipt,
		receiptVersion: 3,
		scopeDigest: hash({
			policyIdentity: receipt.policyIdentity,
			policy: JSON.parse(canonicalPolicyJson(input.policy)),
			configurations,
			inheritingTypes: [...input.inheritingTypes].sort(),
			relations,
		}),
	});
}
