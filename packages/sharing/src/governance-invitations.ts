import type { RolebookPolicy } from "@rolebook/core";
import { effectiveRules, namesPermission } from "./delegation.js";
import type { GovernanceBinding } from "./governance.js";
import { typeCanLieStrictlyBelow } from "./hierarchy-inheritance.js";
import { hierarchyTypeGraph } from "./hierarchy-structure.js";
import type { SharingResourceConfigurations } from "./types.js";

const invitationOptions = new WeakMap<GovernanceBinding, boolean>();

/** All adapters and attachments sharing a binding identity use its first captured setting. */
export function inheritedInvitationOptIn(binding?: GovernanceBinding): boolean {
	if (!binding) return false;
	const captured = invitationOptions.get(binding);
	if (captured !== undefined) return captured;
	const key = "allowInheritedUngovernedInvitations";
	const option = Object.getOwnPropertyDescriptor(binding, key);
	if (
		option
			? !Object.hasOwn(option, "value") ||
				(option.value !== undefined && typeof option.value !== "boolean")
			: key in binding
	)
		throw new TypeError("allowInheritedUngovernedInvitations must be an own boolean data property");
	const value = option?.value === true;
	invitationOptions.set(binding, value);
	return value;
}

/** Conditional and field-limited allows can still authorize a concrete invitation. */
export function inheritedInvitationsSafe(
	policy: RolebookPolicy,
	resources: SharingResourceConfigurations,
	_boundary: "publish" | "tenant",
	derived: readonly { readonly resourceType: string; readonly derivedName: string }[] = [],
): boolean {
	const graph = hierarchyTypeGraph(policy.resources);
	for (const [type, target] of Object.entries(resources)) {
		if (
			target.inheritance !== "ancestors" ||
			!target.adapter.governanceGate ||
			inheritedInvitationOptIn(target.adapter.governanceBinding)
		)
			continue;
		for (const ancestor of Object.keys(policy.resources)) {
			if (!typeCanLieStrictlyBelow(graph, type, ancestor)) continue;
			const source = Object.hasOwn(resources, ancestor) ? resources[ancestor] : undefined;
			const roles = new Set(
				source ? [...Object.values(source.memberRoles), source.ownershipRole] : [],
			);
			// Identity projections can assign every scoped policy role, including on unmanaged ancestors.
			for (const [name, role] of Object.entries(policy.roles))
				if (role.scope === ancestor) roles.add(name);
			for (const role of derived) if (role.resourceType === ancestor) roles.add(role.derivedName);
			for (const name of roles) {
				const rules = effectiveRules(policy, name);
				if (
					!rules ||
					rules.some(
						(rule) =>
							rule.effect === "allow" && namesPermission(rule, target.management.invitations),
					)
				)
					return false;
			}
		}
	}
	return true;
}
