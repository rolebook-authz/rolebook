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
 * so a membership that names it has no policy role here. This is an internal adapter helper, not a
 * package-root export.
 *
 * `otherMemberRoles` holds the static role map of every other resource type on the governance
 * binding. A decision also reads the parties' memberships on those types, so their custom roles
 * compile here too and come back in `otherMemberRoles`.
 */
export function compileGovernanceEffectivePolicy(input: {
	readonly document: string;
	readonly generation: string;
	readonly resourceType: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly otherMemberRoles?: ReadonlyMap<string, Readonly<Record<string, string>>>;
	readonly tenantRoles: TenantCustomRoles;
}):
	| {
			readonly policy: RolebookPolicy;
			readonly memberRoles: Readonly<Record<string, string>>;
			readonly otherMemberRoles: ReadonlyMap<string, Readonly<Record<string, string>>>;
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
	const roleMaps = new Map(input.otherMemberRoles);
	roleMaps.set(input.resourceType, input.memberRoles);
	const catalog = Object.fromEntries(
		[...roleMaps].map(([type, memberRoles]) => [
			type,
			{
				memberRoles,
				ownershipRole: "",
				actions: {},
				management: { members: "", invitations: "", ownership: "" },
				adapter: {},
			},
		]),
	) as unknown as SharingResourceConfigurations;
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
		const compiled = new Map(
			Object.entries(resourcesWithCustomRoles(catalog, classified.available)).map(
				([type, configuration]) => [type, configuration.memberRoles] as const,
			),
		);
		const memberRoles = compiled.get(input.resourceType);
		if (!memberRoles) return "unavailable";
		compiled.delete(input.resourceType);
		return { policy, memberRoles, otherMemberRoles: compiled };
	} catch {
		return "unavailable";
	}
}
