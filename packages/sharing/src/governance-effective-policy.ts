import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import {
	classifyCustomRoles,
	policyWithCustomRoles,
	resourcesWithCustomRoles,
} from "./custom-roles.js";
import type { TenantCustomRoles } from "./policy-store.js";
import type { SharingResourceConfigurations } from "./types.js";

/**
 * Compile the policy document loaded for one tenant inside a governance transaction.
 * Custom roles come from that tenant's stored catalog. A role that does not compile is omitted,
 * so a membership that names it stays unreadable. This is an internal adapter helper, not a
 * package-root export.
 */
export function compileGovernanceEffectivePolicy(input: {
	readonly document: string;
	readonly generation: string;
	readonly resourceType: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly tenantRoles: TenantCustomRoles;
}):
	| {
			readonly policy: RolebookPolicy;
			readonly memberRoles: Readonly<Record<string, string>>;
	  }
	| "unavailable" {
	let parsed: unknown;
	try {
		parsed = JSON.parse(input.document);
	} catch {
		return "unavailable";
	}
	let base: RolebookPolicy;
	try {
		base = definePolicy(parsed as Parameters<typeof definePolicy>[0]);
	} catch {
		return "unavailable";
	}
	const catalog = {
		[input.resourceType]: {
			memberRoles: input.memberRoles,
			ownershipRole: "",
			actions: {},
			management: { members: "", invitations: "", ownership: "" },
			adapter: {},
		},
	} as SharingResourceConfigurations;
	try {
		const classified = classifyCustomRoles(
			base,
			catalog,
			input.tenantRoles,
			base.version ?? input.generation,
		);
		const policy =
			classified.available.length === 0
				? base
				: policyWithCustomRoles(base, base.version ?? input.generation, classified.available);
		const configuration = resourcesWithCustomRoles(catalog, classified.available)[
			input.resourceType
		];
		if (!configuration) return "unavailable";
		return { policy, memberRoles: configuration.memberRoles };
	} catch {
		return "unavailable";
	}
}
